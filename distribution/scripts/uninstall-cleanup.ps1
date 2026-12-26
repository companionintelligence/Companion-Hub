param(
    # Print what the cleanup would stop and remove, and do neither.
    [switch]$DryRun,
    # Also delete the Hub's data: its data folder and tunnel token, the desktop app's own folders,
    # and the Hub's and the apps' Docker volumes. The NSIS uninstaller passes this when "Delete the
    # application data" is ticked. Without it the data stays, so a reinstall comes back paired,
    # with its apps and their data.
    [switch]$DeleteAppData,
    # Only ask whether the Docker engine the Hub used answers, and remove nothing: exit 3 when it
    # doesn't. The NSIS uninstaller asks before it deletes the data, while the user can still start Docker.
    [switch]$CheckEngine
)

$ErrorActionPreference = 'Continue'

function Write-CleanupLog {
    param(
        [string]$Level,
        [string]$Message
    )
    Write-Host "[cleanup][$Level] $Message"
}

# Runs docker with $Arguments. Each element reaches docker as one argument, so a name docker
# printed can't add a second command, which a command string run by Invoke-Expression would allow.
function Invoke-CleanupCommand {
    param([string[]]$Arguments)
    $command = "docker $($Arguments -join ' ')"
    if ($DryRun) {
        Write-CleanupLog 'DRYRUN' "Would run: $command"
        return $true
    }
    try {
        & docker @Arguments | Out-Null
        return $true
    }
    catch {
        Write-CleanupLog 'WARN' "Command failed: $command"
        return $false
    }
}

# Deletes what it can in $Dir, one item at a time, and returns why the first item it couldn't delete
# stayed. A link goes without what it points to.
function Remove-EachItem {
    param([string]$Dir)
    $firstFailure = $null
    foreach ($item in @(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction SilentlyContinue)) {
        $failure = $null
        $isLink = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
        if ($item.PSIsContainer -and -not $isLink) {
            $failure = Remove-EachItem $item.FullName
        }
        else {
            try {
                if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName) }
                else { Remove-Item -LiteralPath $item.FullName -Force -ErrorAction Stop }
            }
            catch { $failure = "$($item.FullName): $($_.Exception.Message)" }
        }
        if ($failure -and -not $firstFailure) { $firstFailure = $failure }
    }
    if ($firstFailure) { return $firstFailure }
    try { Remove-Item -LiteralPath $Dir -Force -ErrorAction Stop }
    catch { return "${Dir}: $($_.Exception.Message)" }
}

function Remove-IfExists {
    param(
        [string]$PathToDelete,
        # For the Hub's data. Remove-Item stops at the first item it can't delete, and one stuck item
        # once kept the whole data folder, secrets included. So try again for a few seconds, for a
        # file that a container or the app is still letting go of, and then delete around it.
        [switch]$Persist
    )
    # SilentlyContinue: when cleaning other users' profiles the existence check can hit
    # a locked-down AppData; stay quiet here (removal failures still log via WARN below).
    if (Test-Path $PathToDelete -ErrorAction SilentlyContinue) {
        if ($DryRun) {
            Write-CleanupLog 'DRYRUN' "Would remove $PathToDelete"
            return
        }
        # The current user's folders come up twice. Wait for a stuck one only the first time.
        if ($null -eq $script:stuckPaths) { $script:stuckPaths = @() }
        $tries = if ($Persist -and $PathToDelete -notin $script:stuckPaths) { 5 } else { 1 }
        for ($try = 1; $try -le $tries; $try++) {
            if ($try -gt 1) { Start-Sleep -Seconds 1 }
            try {
                Remove-Item -Path $PathToDelete -Recurse -Force -ErrorAction Stop
                Write-CleanupLog 'INFO' "Removed $PathToDelete"
                return
            }
            catch { $reason = $_.Exception.Message }
        }
        if ($Persist -and (Test-Path -LiteralPath $PathToDelete -PathType Container)) {
            $reason = Remove-EachItem $PathToDelete
            if (-not $reason) {
                Write-CleanupLog 'INFO' "Removed $PathToDelete"
                return
            }
            $script:stuckPaths += $PathToDelete
        }
        Write-CleanupLog 'WARN' "Failed to remove $PathToDelete ($reason)"
    }
}

# BEGIN hub tunnel folder cleanup
# The desktop keeps its Cloudflare tunnel token in a folder named `tunnel` beside its data
# folder (%APPDATA%\tunnel next to %APPDATA%\companion-hub; compose mounts
# ${ROOT_FOLDER_HOST}/../tunnel), not inside it, so removing the data folder leaves the
# token behind and a reinstall reconnects the old tunnel before it is paired. `tunnel` is a
# generic name another program could also use, so only what the Hub writes there is
# removed, and the folder only once it is empty. Mirrors the Linux uninstall scripts.

# True when the file decodes as a cloudflared tunnel token: base64 of a JSON object holding
# the account tag (a), tunnel id (t) and tunnel secret (s).
function Test-CloudflaredTunnelToken {
    param([string]$TokenPath)
    try {
        $item = Get-Item -LiteralPath $TokenPath -Force -ErrorAction Stop
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
        if ($item.Length -eq 0 -or $item.Length -gt 4096) { return $false }
        $encoded = [IO.File]::ReadAllText($item.FullName) -replace '\s', ''
        switch ($encoded.Length % 4) {
            2 { $encoded += '==' }
            3 { $encoded += '=' }
        }
        $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))
        $parsed = $json | ConvertFrom-Json -ErrorAction Stop
        if ($null -eq $parsed) { return $false }
        $names = @($parsed.PSObject.Properties | ForEach-Object { $_.Name })
        foreach ($key in @('a', 't', 's')) {
            if ($names -cnotcontains $key) { return $false }
        }
        return $true
    }
    catch {
        return $false
    }
}

function Remove-HubTunnelFiles {
    param([string]$TunnelDir)
    try {
        $dir = Get-Item -LiteralPath $TunnelDir -Force -ErrorAction Stop
    }
    catch {
        return
    }
    # Runs over every profile: never follow a junction or symlinked folder.
    if (-not $dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }

    $toRemove = @()
    $tokenPath = Join-Path $dir.FullName 'token'
    if (Test-CloudflaredTunnelToken $tokenPath) { $toRemove += $tokenPath }

    # Marker files the backend writes beside the token: {"tunnelId": ..., "writtenAt"|"foundAt": ...}.
    foreach ($marker in @('registration.json', 'leftover.json')) {
        $markerPath = Join-Path $dir.FullName $marker
        try {
            $markerItem = Get-Item -LiteralPath $markerPath -Force -ErrorAction Stop
            if (-not $markerItem.PSIsContainer -and -not ($markerItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
                ([IO.File]::ReadAllText($markerItem.FullName) -match '"tunnelId"')) {
                $toRemove += $markerPath
            }
        }
        catch { }
    }

    # Written by the desktop when the user clears the token from the tray.
    $clearedMarker = Join-Path $dir.FullName '.user-cleared-token'
    if (Test-Path -LiteralPath $clearedMarker -PathType Leaf -ErrorAction SilentlyContinue) { $toRemove += $clearedMarker }

    if ($DryRun) {
        foreach ($path in $toRemove) { Write-CleanupLog 'DRYRUN' "Would remove $path" }
        return
    }

    foreach ($path in $toRemove) {
        try {
            Remove-Item -LiteralPath $path -Force -ErrorAction Stop
            Write-CleanupLog 'INFO' "Removed $path"
        }
        catch {
            Write-CleanupLog 'WARN' "Failed to remove $path"
        }
    }

    # The backend creates certs\ empty; anything inside it belongs to something else.
    foreach ($emptyDir in @((Join-Path $dir.FullName 'certs'), $dir.FullName)) {
        try {
            $candidate = Get-Item -LiteralPath $emptyDir -Force -ErrorAction Stop
            if (-not $candidate.PSIsContainer -or ($candidate.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
            if (@(Get-ChildItem -LiteralPath $emptyDir -Force -ErrorAction Stop).Count -gt 0) { continue }
            Remove-Item -LiteralPath $emptyDir -Force -ErrorAction Stop
            Write-CleanupLog 'INFO' "Removed $emptyDir"
        }
        catch { }
    }
}
# END hub tunnel folder cleanup

# The desktop app puts its cihub CLI folder on the user PATH (cli_install.rs). Returns
# $PathValue without $Entry, or $null when $Entry isn't in it. Entries are compared expanded
# and case-insensitively; the others are kept exactly as written.
function Remove-PathListEntry {
    param([string]$PathValue, [string]$Entry)
    $target = $Entry.TrimEnd('\')
    $entries = @($PathValue -split ';')
    $kept = @($entries | Where-Object { [Environment]::ExpandEnvironmentVariables($_).Trim().TrimEnd('\') -ne $target })
    if ($kept.Count -eq $entries.Count) { return $null }
    return ($kept -join ';')
}

# Removes $Entry from the Path value under HKCU\$EnvironmentKey and returns whether it did.
# The raw value is read and written back with its own type: an expanded read would turn
# entries like %USERPROFILE%\... into fixed paths, and a plain string type would stop the
# rest from expanding at all.
function Remove-UserPathEntry {
    param([string]$Entry, [string]$EnvironmentKey = 'Environment')
    try {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($EnvironmentKey, -not $DryRun)
        if ($null -eq $key) { return $false }
        try {
            $value = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if ([string]::IsNullOrEmpty($value)) { return $false }
            $updated = Remove-PathListEntry $value $Entry
            if ($null -eq $updated) { return $false }
            if ($DryRun) {
                Write-CleanupLog 'DRYRUN' "Would remove $Entry from the user PATH"
                return $false
            }
            $key.SetValue('Path', $updated, $key.GetValueKind('Path'))
            Write-CleanupLog 'INFO' "Removed $Entry from the user PATH"
            return $true
        }
        finally {
            $key.Close()
        }
    }
    catch {
        Write-CleanupLog 'WARN' "Failed to remove $Entry from the user PATH"
        return $false
    }
}

# The Hub's files in one user's AppData. The CLI folder the desktop app puts on the user PATH
# (cli_install.rs) and the logon script that keeps the Docker Engine's WSL2 distro running
# (engine_alt.rs) go either way. The rest goes only with -DeleteAppData: the data folder holds
# the Hub's identity (.env, state\registered-device-id), its settings, the apps' data and
# backups, and the database password that matches ci_hub_pgdata; the tunnel token beside it
# reconnects the Hub's public address; computer.ci.app.hub holds the desktop app's own settings
# and WebView2 data, which the template's "Delete the application data" box covers too.
function Remove-HubUserFiles {
    param([string]$RoamingAppData, [string]$LocalAppData, [string]$Startup)
    Remove-IfExists (Join-Path $LocalAppData 'Companion Hub')
    Remove-IfExists (Join-Path $Startup 'CompanionHub-WSL-Docker.vbs')
    if (-not $DeleteAppData) { return }
    # Mirror the Debian postrm name list exactly (note the lowercase 'ci-hub').
    foreach ($name in @('Companion Hub', 'companion-hub', 'ci-hub', 'CI-Hub', 'computer.ci.app.hub')) {
        # %LOCALAPPDATA%\Companion Hub is the app's own folder, which the uninstaller running this
        # script can still be using. Waiting for that one would only slow every uninstall down.
        $isData = $name -ne 'Companion Hub'
        Remove-IfExists (Join-Path $RoamingAppData $name) -Persist:$isData
        Remove-IfExists (Join-Path $LocalAppData $name) -Persist:$isData
    }
    # The desktop's data folder is %APPDATA%\companion-hub, so its tunnel folder is %APPDATA%\tunnel.
    Remove-HubTunnelFiles (Join-Path $RoamingAppData 'tunnel')
}

$appData = [Environment]::GetFolderPath('ApplicationData')
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
# Where the desktop app keeps the Hub's data. The Docker cleanup reads the Hub's engine from it.
$hubDataDir = Join-Path $appData 'companion-hub'

# Every user profile. The paths come from the registry (authoritative even when a profile is relocated).
# Other users' profiles are only reachable when the uninstaller runs elevated (per-machine installs), so
# this is best-effort.
$profilePaths = @()
try {
    $profilePaths = Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList' -ErrorAction Stop |
        ForEach-Object { (Get-ItemProperty $_.PSPath -Name ProfileImagePath -ErrorAction SilentlyContinue).ProfileImagePath } |
        # ProfileImagePath is REG_EXPAND_SZ and may hold unexpanded vars (e.g. %SystemDrive%);
        # expand before Test-Path so those profiles aren't silently skipped. No-op if already literal.
        ForEach-Object { if ($_) { [Environment]::ExpandEnvironmentVariables($_) } } |
        Where-Object { $_ -and (Test-Path $_ -ErrorAction SilentlyContinue) }
}
catch {
    Write-CleanupLog 'WARN' 'Unable to enumerate user profiles; cleaning the current user only'
}
# The Hub's data folder in each of them. It records which apps were installed, which -DeleteAppData needs
# for their Docker volumes before it deletes the folder.
$hubDataDirs = @($hubDataDir) + @($profilePaths | ForEach-Object { Join-Path $_ 'AppData\Roaming\companion-hub' })

if ($CheckEngine) {
    Write-CleanupLog 'INFO' 'Checking the Docker engine only; nothing is removed'
}
elseif ($DeleteAppData) {
    Write-CleanupLog 'INFO' "Deleting the Hub's data and Docker volumes too (-DeleteAppData)"
}
else {
    Write-CleanupLog 'INFO' "Keeping the Hub's data folder, tunnel token and Docker volumes; -DeleteAppData removes them"
}

# BEGIN docker cleanup
# For the Docker engine in WSL, the desktop app installs docker.exe in the folder Docker Desktop uses
# (engine_alt.rs) and puts that folder on PATH only for its own docker calls (docker_engine.rs). Docker
# Desktop's installer adds it to PATH; the engine setup doesn't. Without this the cleanup found no
# docker there and left the Hub and every app running. Looks where the app looks, 64-bit Program Files
# first.
function Add-DesktopDockerToPath {
    if (Get-Command docker -ErrorAction SilentlyContinue) { return }
    foreach ($root in @($env:ProgramW6432, $env:ProgramFiles)) {
        if ([string]::IsNullOrWhiteSpace($root)) { continue }
        $bin = [IO.Path]::Combine($root, 'Docker', 'Docker', 'resources', 'bin')
        # Get-Command also returns Docker Desktop's extensionless `docker` shell script for WSL, which
        # Windows can't run. A Docker Desktop that lost docker.exe leaves only that script behind.
        $docker = @(Get-Command ([IO.Path]::Combine($bin, 'docker')) -CommandType Application -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -or [IO.Path]::DirectorySeparatorChar -eq '/' })
        if ($docker.Count -gt 0) {
            $env:PATH = $bin + [IO.Path]::PathSeparator + $env:PATH
            Write-CleanupLog 'INFO' "docker is not on PATH; using the one in $bin"
            return
        }
    }
}

Add-DesktopDockerToPath

# The engine the Hub ran on, as the desktop app and `cihub` recorded it in state\docker-engine.json,
# or $null when there is no usable record.
function Get-HubDockerHost {
    param([string]$DataDir)
    if ([string]::IsNullOrWhiteSpace($DataDir)) { return $null }
    $statePath = [IO.Path]::Combine($DataDir, 'state', 'docker-engine.json')
    if (-not (Test-Path -LiteralPath $statePath -PathType Leaf -ErrorAction SilentlyContinue)) { return $null }
    try {
        $dockerHost = ([IO.File]::ReadAllText($statePath) | ConvertFrom-Json -ErrorAction Stop).dockerHost
    }
    catch {
        $dockerHost = $null
    }
    if ($dockerHost -is [string] -and $dockerHost -match '^(npipe|tcp|unix|ssh)://\S+$') { return $dockerHost }
    Write-CleanupLog 'WARN' "$statePath names no Docker engine; using docker's current context"
    return $null
}

# Points every docker call below at $DockerHost. A PC can have two engines, and docker's current
# context need not be the Hub's: with Docker Desktop current and stopped, and the Hub on the engine in
# WSL, the cleanup removed nothing, and the next install started with the old Hub's database.
# DOCKER_HOST bypasses the TLS settings a context keeps, so the WSL engine's client certificate is
# named here. Kept in step with `apply_docker_host` in the desktop's docker_engine.rs.
function Use-DockerHost {
    param([string]$DockerHost)
    $env:DOCKER_HOST = $DockerHost
    $env:DOCKER_CONTEXT = $null
    $env:DOCKER_TLS_VERIFY = $null
    $env:DOCKER_CERT_PATH = $null
    if ($DockerHost.TrimEnd('/') -eq 'tcp://127.0.0.1:2376') {
        $env:DOCKER_TLS_VERIFY = '1'
        $env:DOCKER_CERT_PATH = [IO.Path]::Combine([Environment]::GetFolderPath('UserProfile'), '.docker', 'companionhub-wsl')
    }
}

$hubDockerHost = Get-HubDockerHost $hubDataDir
if ($hubDockerHost) {
    Write-CleanupLog 'INFO' "Using the Docker engine the Hub ran on: $hubDockerHost"
    Use-DockerHost $hubDockerHost
}

if ($CheckEngine) {
    # With no engine recorded there is nothing to say the Hub ever ran in Docker here.
    if (-not $hubDockerHost) { exit 0 }
    if (Get-Command docker -ErrorAction SilentlyContinue) {
        docker version 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { exit 0 }
    }
    Write-CleanupLog 'WARN' "The Docker engine the Hub ran on ($hubDockerHost) is not answering"
    exit 3
}

# The engine the desktop app sets up in WSL answers only while its WSL distro runs. Stopped, every
# docker call below fails behind 2>$null and the log reads like a run that found nothing to remove.
# The cleanup doesn't start the engine. It says so and goes on.
function Test-DockerEngine {
    docker version 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { return $true }
    if ($hubDockerHost) {
        $engine = "The Docker engine the Hub ran on ($hubDockerHost)"
    }
    else {
        $context = @(docker context show 2>$null) | Select-Object -First 1
        $engine = if ($context) { "The Docker engine (context $context)" } else { 'The Docker engine' }
    }
    Write-CleanupLog 'WARN' "$engine is not answering; the Hub's and the apps' containers may remain"
    return $false
}

function Get-ContainerNamesByFilter {
    param([string]$Filter)
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        return @()
    }
    try {
        return docker ps -a --filter $Filter --format '{{.Names}}' 2>$null
    }
    catch {
        return @()
    }
}

# Collect the unique image IDs used by a compose project (pulled or built). Must be
# called before the project's containers are removed — refs can't be recovered after.
function Get-ProjectImageIds {
    param([string]$Project)
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return @() }
    $ids = @()
    try {
        $containerIds = docker ps -a --filter "label=com.docker.compose.project=$Project" -q 2>$null
        foreach ($cid in $containerIds) { if ($cid) { $ids += docker inspect --format '{{.Image}}' $cid 2>$null } }
        $ids += docker images --filter "label=com.docker.compose.project=$Project" -q 2>$null
    }
    catch { }
    return $ids | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
}

# Compose projects of the containers that carry $Label. The NSIS hook, the .msi and Chocolatey
# run this script with Windows PowerShell 5.1, which drops the inner double quotes of an
# argument it passes to docker: '{{.Label "com.docker.compose.project"}}' arrived as
# {{.Label com.docker.compose.project}}, docker failed with 'function "com" not defined',
# and no app was removed. Keep double quotes out of every template passed to docker; a Go raw
# string in backticks names the label without them. Splitting '{{.Labels}}' on commas instead
# would also pick up a project named inside another label's value ("x,com.docker.compose.project=y").
function Get-ComposeProjectsByLabel {
    param([string]$Label)
    docker ps -a --filter "label=$Label" --format '{{.Label `com.docker.compose.project`}}' 2>$null
}

# Anonymous volumes the given containers mount. `docker rm -v` removes a container's anonymous
# volume only when the engine made it with that container. When Compose recreates a container it
# mounts the old anonymous volume into the new one by name, and `rm -v` then leaves it behind:
# RabbitMQ's data outlived an uninstall that way after a desktop launch had recreated the stack.
function Get-AnonymousVolumes {
    param([string[]]$Containers)
    $Containers = @($Containers | Where-Object { $_ })
    if (-not $Containers) { return }
    $anonymous = @(docker volume ls -q --filter label=com.docker.volume.anonymous 2>$null)
    $mounted = (docker inspect --format '{{range .Mounts}}{{.Name}} {{end}}' $Containers 2>$null) -join ' '
    $mounted -split '\s+' | Where-Object { $_ -and $_ -in $anonymous } | Select-Object -Unique
}

# Removes those of $Names that are still there once their containers are gone.
function Remove-AnonymousVolumes {
    param([string[]]$Names)
    $Names = @($Names | Where-Object { $_ })
    if (-not $Names) { return }
    $left = @(docker volume ls -q --filter label=com.docker.volume.anonymous 2>$null)
    foreach ($name in ($Names | Select-Object -Unique)) {
        if ($name -in $left) { Invoke-CleanupCommand @('volume', 'rm', $name) }
    }
}

# The Hub queue's volumes that no container uses any more. The queue keeps its data in an anonymous
# volume. An uninstall that keeps the data leaves that volume behind, and the next install makes a new
# one. Docker records nothing that ties it to the Hub, so go by what it holds: RabbitMQ data that names
# both of the Hub's queues (queue.module.ts). One container looks, with the volumes mounted read-only
# and no network, from the first of $Images that is on this PC.
function Get-UnusedHubQueueVolumes {
    param([string[]]$Images)
    $unused = @(docker volume ls -q --filter dangling=true --filter label=com.docker.volume.anonymous 2>$null |
        Where-Object { $_ -match '^[0-9a-f]{64}$' })
    if (-not $unused) { return }
    # No double quotes, which Windows PowerShell 5.1 would drop.
    $find = 'for d in /v/*; do if [ -d $d/mnesia ] && grep -rqaF repo-queue $d/mnesia && grep -rqaF app-events-queue $d/mnesia; then echo ${d##*/}; fi; done'
    foreach ($image in ($Images | Where-Object { $_ })) {
        $found = @()
        # Some at a time, as Windows limits the length of a command.
        for ($i = 0; $i -lt $unused.Count; $i += 25) {
            $mounts = foreach ($name in ($unused | Select-Object -Skip $i -First 25)) { '-v'; "${name}:/v/${name}:ro" }
            $found += docker run --rm --pull never --network none --user 0 --entrypoint sh $mounts $image -c $find 2>$null
            if ($LASTEXITCODE -ne 0) { break }
        }
        if ($LASTEXITCODE -eq 0) { return $found | Where-Object { $_ -in $unused } }
    }
    Write-CleanupLog 'INFO' "Could not check $($unused.Count) unused anonymous volume(s) for old Hub queue data; they stay"
}

# Stops the containers in $Ids with one call, so side by side. Docker gives each the time to shut down that it
# was created with: 2 minutes for the Hub's database, 10 seconds where nothing is set. The removal that follows
# takes one that didn't stop all the same.
function Stop-Containers {
    param([string]$What, [string[]]$Ids)
    $Ids = @($Ids | Where-Object { $_ } | Select-Object -Unique)
    if (-not $Ids) { return }
    if (-not $DryRun) { Write-CleanupLog 'INFO' "Stopping $What" }
    $null = Invoke-CleanupCommand (@('stop') + $Ids)
}

# `docker rm -f` alone kills a database in the middle of its work, and without -DeleteAppData its data stays for
# the next install. The Hub stops first: every few minutes it writes down which apps run, and an app that it saw
# go down here would stay down after a reinstall. What else runs is looked up only then, as the Hub can start an
# app until it is down. The lookup finds what the removal below takes: the containers of the Hub's and the apps'
# compose projects, and those on the Hub's networks.
function Stop-HubAndApps {
    $hubProjects = @('ci-os-hub', 'ci-hub')
    # A Hub from before the rename has the service ci-os-hub, in either project.
    $hub = @(
        foreach ($project in $hubProjects) {
            foreach ($service in @('ci-os-hub', 'ci-hub')) {
                docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$service" 2>$null
            }
        }
    )
    Stop-Containers 'the Hub' $hub

    $projects = $hubProjects + @(Get-ComposeProjectsByLabel 'ci-hub.managed=true') + @(Get-ComposeProjectsByLabel 'ci-os-hub.managed=true') |
        Where-Object { $_ -match '^[A-Za-z0-9][A-Za-z0-9_.-]*$' } | Select-Object -Unique
    $running = @(
        foreach ($project in $projects) { docker ps -q --filter "label=com.docker.compose.project=$project" 2>$null }
        foreach ($network in @('ci_hub_network', 'ci-hub_network', 'ci_os_hub_network', 'ci-os-hub_network')) { docker ps -q --filter "network=$network" 2>$null }
    )
    Stop-Containers 'its database and apps, which can take a few minutes' ($running | Where-Object { $_ -notin $hub })
}

# Each app's compose project, <app>_<store>, by the folders the Hub keeps for it: apps\<store>\<app> while
# it is installed, and app-data\<store>\<app> also once it was removed with its data kept. The same folders
# that list_app_projects reads in the deb and rpm scripts.
function Get-RecordedAppProjects {
    param([string[]]$DataDirs)
    $projects = foreach ($dataDir in ($DataDirs | Where-Object { $_ })) {
        foreach ($folder in @('apps', 'app-data')) {
            $root = [IO.Path]::Combine($dataDir, $folder)
            foreach ($store in (Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue)) {
                foreach ($app in (Get-ChildItem -LiteralPath $store.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
                    "$($app.Name)_$($store.Name)"
                }
            }
        }
    }
    $projects | Where-Object { $_ -match '^[A-Za-z0-9][A-Za-z0-9_.-]*$' } | Select-Object -Unique
}

# Stopping an app removes its containers, and so does an uninstall that keeps the data. Its volumes stay,
# with no container left to say that they are a Hub app's. So -DeleteAppData also takes the volumes compose
# labelled for each project in $Projects. None of those had a container with the Hub's label, so one that
# has containers all the same is another project of that name, and keeps its volumes.
function Remove-RecordedAppVolumes {
    param([string[]]$Projects)
    foreach ($project in $Projects) {
        $volumes = @(docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}' 2>$null | Where-Object { $_ })
        if (-not $volumes) { continue }
        if (docker ps -a -q --filter "label=com.docker.compose.project=$project" 2>$null) {
            Write-CleanupLog 'INFO' "Keeping the volumes of ${project}: its containers are not the Hub's"
            continue
        }
        foreach ($volume in $volumes) { $null = Invoke-CleanupCommand @('volume', 'rm', $volume) }
    }
}

# Marketplace apps run as their own compose projects (<app>_<store>), separate from
# the Hub stack. New apps carry `ci-hub.managed=true`; pre-rename apps carry
# `ci-os-hub.managed=true`. Discover the union, then remove each project's
# containers, networks (except the shared Hub networks), volumes, and images.
function Remove-MarketplaceApps {
    param([string[]]$DataDirs)
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return }

    $managedProjects = @()
    try {
        $managedProjects = @(
            Get-ComposeProjectsByLabel 'ci-hub.managed=true'
            Get-ComposeProjectsByLabel 'ci-os-hub.managed=true'
        ) |
            Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
    }
    catch {
        Write-CleanupLog 'WARN' 'Unable to enumerate managed marketplace app containers'
        return
    }

    foreach ($project in $managedProjects) {
        if ([string]::IsNullOrWhiteSpace($project)) { continue }
        # Defense-in-depth: only act on values matching Docker's compose-project charset
        # before interpolating them into Docker arguments.
        if ($project -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]*$') { continue }
        # The Hub's own compose services also carry managed=true; the dedicated
        # Hub-stack cleanup below is the single source of truth, so skip it here.
        if ($project -in @('ci-os-hub', 'ci-hub')) { continue }

        $projectImages = Get-ProjectImageIds $project

        $containerIds = docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.ID}}' 2>$null
        # Volumes are data, so they go only with -DeleteAppData. -v takes a container's anonymous
        # volumes with it.
        $appAnonymousVolumes = @()
        $removeContainer = @('rm', '-f')
        if ($DeleteAppData) {
            $appAnonymousVolumes = Get-AnonymousVolumes $containerIds
            $removeContainer = @('rm', '-f', '-v')
        }
        foreach ($cid in $containerIds) { if ($cid) { Invoke-CleanupCommand ($removeContainer + $cid) } }

        $appNetworks = docker network ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}' 2>$null
        foreach ($net in $appNetworks) {
            if ($net -match '^[A-Za-z0-9][A-Za-z0-9_.-]*$' -and $net -notin @('bridge', 'host', 'none', 'ci_hub_network', 'ci-hub_network', 'ci_os_hub_network', 'ci-os-hub_network')) {
                Invoke-CleanupCommand @('network', 'rm', $net)
            }
        }

        if ($DeleteAppData) {
            $appVolumes = docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}' 2>$null
            foreach ($vol in $appVolumes) { if ($vol) { Invoke-CleanupCommand @('volume', 'rm', $vol) } }
            Remove-AnonymousVolumes $appAnonymousVolumes
        }

        foreach ($img in $projectImages) { if ($img) { Invoke-CleanupCommand @('image', 'rm', '-f', $img) } }
    }

    if ($DeleteAppData) {
        Remove-RecordedAppVolumes (Get-RecordedAppProjects $DataDirs | Where-Object { $_ -notin $managedProjects })
    }
}

if (Get-Command docker -ErrorAction SilentlyContinue) {
    $engineAnswers = Test-DockerEngine
    if ($engineAnswers -and -not $DeleteAppData) { Stop-HubAndApps }
    Remove-MarketplaceApps $hubDataDirs

    $hubImages = @(Get-ProjectImageIds 'ci-os-hub') + @(Get-ProjectImageIds 'ci-hub') |
        Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique

    $containerNames = @()
    $containerNames += Get-ContainerNamesByFilter 'label=com.docker.compose.project=ci-os-hub'
    $containerNames += Get-ContainerNamesByFilter 'label=com.docker.compose.project=ci-hub'
    $containerNames += Get-ContainerNamesByFilter 'network=ci_hub_network'
    $containerNames += Get-ContainerNamesByFilter 'network=ci-hub_network'
    $containerNames += Get-ContainerNamesByFilter 'network=ci_os_hub_network'
    $containerNames += Get-ContainerNamesByFilter 'network=ci-os-hub_network'

    $containerNames = $containerNames | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique
    # As in the app pass, volumes go only with -DeleteAppData; -v takes anonymous volumes
    # (RabbitMQ's data) with the container.
    $hubAnonymousVolumes = @()
    $queueImages = @()
    $removeContainer = @('rm', '-f')
    if ($DeleteAppData) {
        # The image the queue runs, asked while its container is still there.
        $queueImages = @(docker inspect --format '{{.Image}}' ci-hub-queue 2>$null) + 'rabbitmq:4-alpine'
        $hubAnonymousVolumes = Get-AnonymousVolumes $containerNames
        $removeContainer = @('rm', '-f', '-v')
    }
    foreach ($name in $containerNames) {
        Invoke-CleanupCommand ($removeContainer + $name)
    }

    # The network names older installs used, plus every network and volume the Hub's compose
    # projects created, whatever its name (ci-hub_edge and ci-hub_internal among them). Also
    # every app network: the ci-hub container joins them, so the app pass above can't remove
    # one while the Hub still runs. A network that links two apps (app-link.service.ts) belongs to no
    # compose project and has only its own label.
    $hubProjects = @('ci-os-hub', 'ci-hub')
    $networks = @('ci_hub_network', 'ci-hub_network', 'ci_os_hub_network', 'ci-os-hub_network')
    $networkLabels = @($hubProjects | ForEach-Object { "com.docker.compose.project=$_" }) + @('ci-hub.managed=true', 'ci-os-hub.managed=true', 'ci-hub.app-link=true')
    foreach ($label in $networkLabels) {
        $networks += docker network ls --filter "label=$label" --format '{{.Name}}' 2>$null
    }
    # Docker lets a network be called almost anything ('a b', 'x;y'). Neither the Hub nor Compose
    # names one like that, so skip such names, as the app pass skips such projects.
    foreach ($network in ($networks | Where-Object { $_ -match '^[A-Za-z0-9][A-Za-z0-9_.-]*$' } | Select-Object -Unique)) {
        Invoke-CleanupCommand @('network', 'rm', $network)
    }

    if ($DeleteAppData) {
        # The Hub's own volumes: every volume compose labelled for one of $hubProjects, and the Hub
        # stack's three volumes by their whole names, bare as the prod compose file pins them or with a
        # Hub project's name in front (isHubStackVolume in scripts/hub-cleanup-lib.ts, which `cihub reset`
        # uses). hub_tailscale_state can exist without a label. A volume whose name only contains one of
        # these, such as a database backup called ci_hub_pgdata_backup, is not the Hub's and stays.
        $hubVolumeProjects = @('ci-os-hub', 'ci-hub', 'runtipi', 'runcihub')
        $hubStackVolumes = foreach ($key in @('ci_hub_pgdata', 'ci_hub_app_data', 'hub_tailscale_state')) {
            $key
            foreach ($project in $hubVolumeProjects) { "${project}_$key" }
        }
        $volumes = @()
        try {
            $volumes += docker volume ls --format '{{.Name}}' 2>$null | Where-Object { $_ -cin $hubStackVolumes }
            foreach ($project in $hubProjects) {
                $volumes += docker volume ls --filter "label=com.docker.compose.project=$project" --format '{{.Name}}' 2>$null
            }
        }
        catch {
            Write-CleanupLog 'WARN' 'Unable to enumerate Docker volumes'
        }

        foreach ($volume in ($volumes | Where-Object { $_ } | Select-Object -Unique)) {
            Invoke-CleanupCommand @('volume', 'rm', $volume)
        }
        Remove-AnonymousVolumes $hubAnonymousVolumes
        # Before the images go, as the check runs one of them.
        foreach ($volume in (Get-UnusedHubQueueVolumes $queueImages)) { Invoke-CleanupCommand @('volume', 'rm', $volume) }
    }

    foreach ($img in $hubImages) { if ($img) { Invoke-CleanupCommand @('image', 'rm', '-f', $img) } }
} else {
    Write-CleanupLog 'INFO' 'Docker is not available; skipping Docker cleanup'
}
# END docker cleanup

# WSL stops a distro soon after its last program ends, so the desktop app (wsl.rs) and its logon script
# (engine_alt.rs) keep the Docker engine's distro up with `wsl.exe -d Ubuntu -u root -- sleep infinity`.
# Those outlive the app. One started by an app version from before working_dir.rs works in the install
# folder, which Windows then doesn't delete. They stop here, after the Docker cleanup, which needs the
# engine up, and only when the Hub ran on that engine and nothing else runs on it: without them the
# distro stops, and every container in it.
function Stop-WslKeepalive {
    if (-not $hubDockerHost -or $hubDockerHost.TrimEnd('/') -ne 'tcp://127.0.0.1:2376') { return }
    foreach ($needed in @('Get-CimInstance', 'docker')) {
        if (-not (Get-Command $needed -ErrorAction SilentlyContinue)) { return }
    }

    $keepaliveCommand = '^"?([^"]*\\)?wsl(\.exe)?"?\s+-d\s+Ubuntu(-\S+)?\s+-u\s+root\s+--\s+sleep\s+infinity\s*$'
    $session = (Get-Process -Id $PID).SessionId
    $keepalives = @(Get-CimInstance Win32_Process -Filter "Name='wsl.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -eq $session -and $_.CommandLine -match $keepaliveCommand })
    if ($keepalives.Count -eq 0) { return }

    if ($DryRun) {
        Write-CleanupLog 'DRYRUN' "Would stop what keeps the Docker engine's WSL distro running, unless other containers run there"
        return
    }
    $running = @(docker ps -q 2>$null | Where-Object { $_ })
    if ($LASTEXITCODE -ne 0) {
        Write-CleanupLog 'WARN' "Docker in WSL is not answering; leaving what keeps its WSL distro running"
        return
    }
    if ($running.Count -gt 0) {
        Write-CleanupLog 'INFO' "Other containers run on Docker in WSL; leaving what keeps its WSL distro running"
        return
    }
    foreach ($keepalive in $keepalives) {
        # One wsl.exe starts the other, so the second can be gone by the time its turn comes.
        Stop-Process -Id $keepalive.ProcessId -Force -ErrorAction SilentlyContinue
        Wait-Process -Id $keepalive.ProcessId -Timeout 5 -ErrorAction SilentlyContinue
    }
    Write-CleanupLog 'INFO' "Stopped what kept the Docker engine's WSL distro running"
}

Stop-WslKeepalive

# Current user. GetFolderPath honors relocated/roaming AppData.
Remove-HubUserFiles $appData $localAppData ([Environment]::GetFolderPath('Startup'))

# The CLI folder the desktop app put on the user PATH (cli_install.rs) goes either way.
if (Remove-UserPathEntry (Join-Path $localAppData 'Companion Hub\bin')) {
    # Tell running programs, Explorer above all, that the environment changed. Otherwise an app
    # started from Explorer after a reinstall still sees the old entry and doesn't add it back.
    # Clearing a variable that isn't set changes nothing and sends that notice.
    [Environment]::SetEnvironmentVariable('CompanionHubUninstall', $null, 'User')
}

# All user profiles — parity with the Debian postrm, which cleans every user's home
# (root + uid>=1000), not just the one running the uninstall. Remove-IfExists is idempotent,
# so re-touching the current user is a no-op.
foreach ($profilePath in $profilePaths) {
    Remove-HubUserFiles (Join-Path $profilePath 'AppData\Roaming') (Join-Path $profilePath 'AppData\Local') (Join-Path $profilePath 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup')
}

# The inbound rule the WSL engine install adds so the Hub can reach the desktop app's update
# listener (engine_alt.rs). Removing a firewall rule needs admin rights: Chocolatey runs this
# script elevated, while the per-user NSIS uninstaller doesn't, so there it only logs a warning.
function Remove-UpdateListenerFirewallRule {
    $name = 'CompanionHub-UpdateListener-WSL'
    if (-not (Get-Command Get-NetFirewallRule -ErrorAction SilentlyContinue)) { return }
    if (-not (Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue)) { return }
    if ($DryRun) {
        Write-CleanupLog 'DRYRUN' "Would remove the firewall rule $name"
        return
    }
    try {
        Remove-NetFirewallRule -Name $name -ErrorAction Stop
        Write-CleanupLog 'INFO' "Removed the firewall rule $name"
    }
    catch {
        Write-CleanupLog 'WARN' "Could not remove the firewall rule $name"
    }
}

Remove-UpdateListenerFirewallRule

$registryPath = 'HKLM:\SOFTWARE\Classes\cihub'
if (Test-Path $registryPath) {
    if ($DryRun) {
        Write-CleanupLog 'DRYRUN' "Would remove $registryPath"
    }
    else {
        try {
            Remove-Item -Path $registryPath -Recurse -Force -ErrorAction Stop
            Write-CleanupLog 'INFO' 'Removed cihub protocol registry key'
        }
        catch {
            Write-CleanupLog 'WARN' 'Could not remove cihub protocol registry key'
        }
    }
}

Write-CleanupLog 'INFO' 'Uninstall cleanup finished'
