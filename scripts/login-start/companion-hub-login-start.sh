#!/bin/sh
# Starts the Companion Hub containers that Docker could not start at boot because something they
# need was not there yet. A container someone stopped is left alone. The two cases:
# - A bind-mounted file, when the home folder is unlocked at login (eCryptfs, fscrypt,
#   systemd-homed).
# - The address a port is published on. The Hub's API listens on this machine's Tailscale
#   address, and Tailscale can bring that up after Docker starts.
#
# Run at each login by companion-hub-login-start.service. `cihub up` and the desktop app's
# headless mode (`companion-hub --detached`) install the same copy of this file; its source is
# scripts/login-start/companion-hub-login-start.sh in CI-Hub. Every exit is 0: a login with
# nothing to start, or no Docker, is normal and must not leave a failed unit behind.
set -u
log() { echo "companion-hub-login-start: $*"; }

i=0
until docker info >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    log "Docker did not answer within 120 s; started nothing"
    exit 0
  fi
  sleep 2
done

# True when this machine has the IPv4 address $1. Read from the kernel's table, so the script
# needs nothing but docker. A table that can't be read holds nothing back.
fib=${COMPANION_HUB_FIB_TRIE:-/proc/net/fib_trie}
has_address() {
  [ -r "$fib" ] || return 0
  awk -v ip="$1" '$2 == ip { getline; if (/host LOCAL/) found = 1 } END { exit !found }' "$fib"
}

# Wait up to 120 s for every address ci-hub's ports are published on. Leaves the one that is
# still missing in $address.
wait_for_addresses() {
  k=0
  for address in $(docker inspect --format '{{range .HostConfig.PortBindings}}{{range .}}{{.HostIp}} {{end}}{{end}}' ci-hub 2>/dev/null); do
    case "$address" in 0.0.0.0|127.*|*:*) continue ;; esac
    until has_address "$address"; do
      k=$((k + 1))
      [ "$k" -lt 60 ] || return 1
      sleep 2
    done
  done
}

# When a port can't be published, Docker takes the container off the network it was joining, for
# good: without this, the Hub could start without its database's network (Docker 29.6). These are
# ci-hub's networks in docker-compose.prod.yml (edge-network-compose.test.ts compares them). The Hub
# puts itself back on ci-hub_origin and on every app's network. Leaves the one it could not join in
# $network.
restore_hub_networks() {
  joined=$(docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' ci-hub 2>/dev/null)
  while read -r network options; do
    case " $joined " in *" $network "*) continue ;; esac
    docker network inspect "$network" >/dev/null 2>&1 || continue
    # shellcheck disable=SC2086 # the options are several words
    docker network connect $options "$network" ci-hub >/dev/null 2>&1 || return 1
    log "put ci-hub back on $network"
  done <<EOF
ci-hub_network --gw-priority 1 --alias ci-hub --alias ci-os-hub --alias host.docker.internal
ci-os-hub_network --alias ci-hub --alias ci-os-hub --alias host.docker.internal
ci-hub_internal --alias ci-hub --ip 10.128.0.10
ci-hub_edge --alias ci-hub --ip 10.128.0.5
EOF
}

ids=$( {
  docker ps -aq --filter label=ci-hub.managed=true --filter status=exited
  docker ps -aq --filter label=ci-hub.managed=true --filter status=created
  docker ps -aq --filter label=com.docker.compose.project=ci-hub --filter status=exited
  docker ps -aq --filter label=com.docker.compose.project=ci-hub --filter status=created
} | sort -u)

# One line per candidate: <0 for ci-hub, 1 otherwise>|<name>|<missing source, or
# "address">. Sorted, so the Hub starts first and brings back what its own boot handles (Traefik).
candidates=""
for id in $ids; do
  info=$(docker inspect --format '{{.Name}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.Error}}' "$id" 2>/dev/null) || continue
  name=${info%%|*}; name=${name#/}
  rest=${info#*|}
  policy=${rest%%|*}
  error=${rest#*|}
  case "$policy" in unless-stopped|always) ;; *) continue ;; esac
  case "$error" in
    *"error mounting"*)
      src=$(printf '%s\n' "$error" | sed -n 's/.*mount src=\([^,]*\),.*/\1/p')
      ;;
    *"cannot assign requested address"*)
      # Only the Hub: which networks another container lost is not known here.
      [ "$name" = "ci-hub" ] || continue
      src=address
      ;;
    *) continue ;;
  esac
  [ -n "$src" ] || continue
  if [ "$name" = "ci-hub" ]; then rank=0; else rank=1; fi
  candidates="$candidates$rank|$name|$src
"
done

if [ -z "$candidates" ]; then
  exit 0
fi

printf '%s' "$candidates" | sort | while IFS='|' read -r rank name src; do
  [ -n "$name" ] || continue
  if [ "$src" = "address" ]; then
    why="whose address was not up at boot"
  else
    why="which could not mount $src at boot"
    j=0
    while [ ! -e "$src" ] && [ "$j" -lt 30 ]; do
      j=$((j + 1))
      sleep 2
    done
    if [ ! -e "$src" ]; then
      log "left $name stopped: $src is still missing"
      continue
    fi
  fi
  if [ "$name" = "ci-hub" ]; then
    # Before the one start, never by trying again: each failed start costs another network.
    if ! wait_for_addresses; then
      log "left ci-hub stopped: this machine does not have the address $address. Is Tailscale connected? \`cihub restart\` starts the Hub without it"
      continue
    fi
    if ! restore_hub_networks; then
      log "left ci-hub stopped: could not put it back on $network. \`cihub restart\` repairs it"
      continue
    fi
  fi
  if docker start "$name" >/dev/null 2>&1; then
    log "started $name, $why"
  else
    log "could not start $name"
  fi
done
exit 0
