#!/usr/bin/env node
/**
 * Prepares the committed Xcode project, in a CI checkout, for a manually signed App Store build.
 *
 * `tauri ios build` signs only the app target from its own signing variables, and takes one profile.
 * The app embeds a WidgetKit extension, which needs a profile of its own. So this writes manual
 * signing into both targets and both profiles into ExportOptions.plist, which Tauri merges its own
 * values into and exports with. It also writes the options for an App Store Connect upload and
 * installs both profiles where Xcode looks for them.
 *
 * In (environment):
 *   IOS_TEAM_ID               the team both profiles must belong to
 *   IOS_SIGNING_IDENTITY      "Apple Distribution" or "iPhone Distribution", as found in the keychain
 *   IOS_APP_PROFILE           the app's .mobileprovision, and IOS_APP_PROFILE_PLIST, the same
 *                             decoded with `security cms -D -i`
 *   IOS_WIDGET_PROFILE        the widget's, and IOS_WIDGET_PROFILE_PLIST
 *   IOS_UPLOAD_OPTIONS        where to write the export options for the upload
 *
 * Profile names, ids and the team name are masked first: this repository's logs are public.
 * It rewrites project.pbxproj and ExportOptions.plist, so never run it on a working copy you keep.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apple = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src-tauri/gen/apple');
const PBXPROJ = path.join(apple, 'ci-os-hub-mobile.xcodeproj/project.pbxproj');
const EXPORT_OPTIONS = path.join(apple, 'ExportOptions.plist');
const APP_ENTITLEMENTS = path.join(apple, 'ci-os-hub-mobile_iOS/ci-os-hub-mobile_iOS.entitlements');

const BUNDLES = [
  {
    label: 'app',
    target: 'ci-os-hub-mobile_iOS',
    env: 'IOS_APP_PROFILE',
    secret: 'APPLE_PROVISIONING_PROFILE_BASE64',
    entitlements: APP_ENTITLEMENTS,
  },
  { label: 'widget', target: 'CompanionHubWidgets', env: 'IOS_WIDGET_PROFILE', secret: 'APPLE_WIDGET_PROVISIONING_PROFILE_BASE64' },
];

function fail(messages) {
  for (const message of messages) console.log(`::error::${message}`);
  process.exit(1);
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) fail([`${name} is not set.`]);
  return value;
}

/** Reads the XML property lists Apple writes: dictionaries, arrays, strings, numbers, booleans, dates, data. */
function parsePlist(xml) {
  const tokens = (xml.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/g, '').match(/<[^>]+>|[^<]+/g) ?? []).filter(
    (token) => token.startsWith('<') || token.trim() !== '',
  );
  let at = 0;
  const unescapeXml = (text) =>
    text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
  const textUpTo = (close) => {
    let text = '';
    while (at < tokens.length && tokens[at] !== close) text += tokens[at++];
    at++;
    return unescapeXml(text);
  };
  const value = (token) => {
    if (token === '<true/>') return true;
    if (token === '<false/>') return false;
    if (token === '<dict/>') return {};
    if (token === '<array/>') return [];
    if (token === '<string/>' || token === '<data/>') return '';
    if (token === '<dict>') {
      const dict = {};
      while (at < tokens.length && tokens[at] !== '</dict>') {
        if (tokens[at++] !== '<key>') throw new Error('a dictionary entry without a <key>');
        const key = textUpTo('</key>');
        dict[key] = value(tokens[at++]);
      }
      at++;
      return dict;
    }
    if (token === '<array>') {
      const array = [];
      while (at < tokens.length && tokens[at] !== '</array>') array.push(value(tokens[at++]));
      at++;
      return array;
    }
    const scalar = token?.match(/^<(string|integer|real|date|data)>$/)?.[1];
    if (!scalar) throw new Error(`unexpected ${token ?? 'end'} in a property list`);
    const text = textUpTo(`</${scalar}>`);
    return scalar === 'integer' || scalar === 'real' ? Number(text) : text;
  };
  while (at < tokens.length && !tokens[at].startsWith('<plist')) at++;
  at++;
  return value(tokens[at++]);
}

function plistXml(value, indent = '') {
  const escapeXml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  if (typeof value === 'boolean') return `${indent}<${value}/>`;
  if (typeof value === 'string') return `${indent}<string>${escapeXml(value)}</string>`;
  const entries = Object.entries(value).flatMap(([key, item]) => [`${indent}\t<key>${escapeXml(key)}</key>`, plistXml(item, `${indent}\t`)]);
  return [`${indent}<dict>`, ...entries, `${indent}</dict>`].join('\n');
}

function writePlist(file, dict) {
  const header =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n';
  writeFileSync(file, `${header}<plist version="1.0">\n${plistXml(dict)}\n</plist>\n`);
}

/** A workflow command's data, with the characters the runner reads specially escaped. */
const commandData = (text) => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function targetConfigurations(pbxproj, target) {
  const list = pbxproj.match(
    new RegExp(
      `/\\* Build configuration list for PBXNativeTarget "${escapeRegExp(target)}" \\*/ = \\{\\s*isa = XCConfigurationList;\\s*buildConfigurations = \\(([^)]*)\\)`,
    ),
  );
  if (!list) fail([`project.pbxproj has no target ${target}.`]);
  return list[1].match(/\b[0-9A-F]{24}\b/g) ?? [];
}

function buildSettings(pbxproj, id) {
  const block = new RegExp(
    `\\n\\t\\t${id} /\\* [^\\n]* \\*/ = \\{\\n\\t\\t\\tisa = XCBuildConfiguration;[\\s\\S]*?\\n\\t\\t\\tbuildSettings = \\{\\n([\\s\\S]*?)\\n\\t\\t\\t\\};`,
  ).exec(pbxproj);
  if (!block) fail([`project.pbxproj has no build settings for configuration ${id}.`]);
  const end = block.index + block[0].length - '\n\t\t\t};'.length;
  return { start: end - block[1].length, end, settings: block[1] };
}

function bundleIdOf(pbxproj, target) {
  const ids = new Set(
    targetConfigurations(pbxproj, target).map((id) => buildSettings(pbxproj, id).settings.match(/PRODUCT_BUNDLE_IDENTIFIER = "?([^";]+)"?;/)?.[1]),
  );
  if (ids.size !== 1 || ids.has(undefined)) fail([`the configurations of ${target} do not agree on one bundle id.`]);
  return [...ids][0];
}

const SIGNING_SETTING =
  /^\t{4}"?(CODE_SIGN_STYLE|CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM|PROVISIONING_PROFILE|PROVISIONING_PROFILE_SPECIFIER)(\[[^\]]*\])?"? = /;

function setManualSigning(pbxproj, target, { identity, teamId, profile }) {
  let out = pbxproj;
  for (const id of targetConfigurations(out, target)) {
    const { start, end, settings } = buildSettings(out, id);
    const added = [
      'CODE_SIGN_STYLE = Manual;',
      `CODE_SIGN_IDENTITY = "${identity}";`,
      `"CODE_SIGN_IDENTITY[sdk=iphoneos*]" = "${identity}";`,
      `DEVELOPMENT_TEAM = "${teamId}";`,
      `"DEVELOPMENT_TEAM[sdk=iphoneos*]" = "${teamId}";`,
      `PROVISIONING_PROFILE_SPECIFIER = "${profile}";`,
      `"PROVISIONING_PROFILE_SPECIFIER[sdk=iphoneos*]" = "${profile}";`,
    ].map((line) => `\t\t\t\t${line}`);
    const kept = settings.split('\n').filter((line) => !SIGNING_SETTING.test(line));
    out = out.slice(0, start) + [...added, ...kept].join('\n') + out.slice(end);
  }
  return out;
}

/** Why this profile cannot sign this bundle for the App Store; empty when it can. */
function profileProblems(profile, { bundleId, teamId, entitlements }) {
  const problems = [];
  const granted = profile.Entitlements ?? {};
  const teams = profile.TeamIdentifier ?? [];
  if (!/^[0-9A-Fa-f-]{36}$/.test(profile.UUID ?? '')) problems.push('has no UUID');
  if (!teams.includes(teamId)) problems.push(`belongs to team ${teams.join(', ') || '(none)'}, not ${teamId}`);
  const appId = granted['application-identifier'];
  if (appId !== `${teamId}.${bundleId}`) problems.push(`is for ${appId ?? '(no application identifier)'}, not ${teamId}.${bundleId}`);
  if (profile.ProvisionedDevices || profile.ProvisionsAllDevices || granted['get-task-allow'] === true) {
    problems.push('is not an App Store distribution profile');
  }
  if (!(Date.parse(profile.ExpirationDate ?? '') > Date.now())) problems.push(`has expired or names no expiry (${profile.ExpirationDate ?? 'none'})`);
  for (const key of Object.keys(entitlements)) {
    if (!(key in granted)) problems.push(`does not grant ${key}, which the app's entitlements ask for`);
  }
  return problems;
}

const teamId = required('IOS_TEAM_ID');
const identity = required('IOS_SIGNING_IDENTITY');
if (!['Apple Distribution', 'iPhone Distribution'].includes(identity))
  fail(['IOS_SIGNING_IDENTITY must be Apple Distribution or iPhone Distribution.']);
const uploadOptions = required('IOS_UPLOAD_OPTIONS');

const bundles = BUNDLES.map((bundle) => {
  const file = required(bundle.env);
  let profile;
  try {
    profile = parsePlist(readFileSync(required(`${bundle.env}_PLIST`), 'utf8'));
  } catch (error) {
    fail([`${bundle.secret} did not decode to a provisioning profile (${error.message}).`]);
  }
  return { ...bundle, file, profile };
});

// Before anything below can print a name.
for (const { profile } of bundles) {
  for (const value of [profile.Name, profile.UUID, profile.TeamName]) {
    if (typeof value === 'string' && value.length >= 3) console.log(`::add-mask::${commandData(value)}`);
  }
}

let pbxproj = readFileSync(PBXPROJ, 'utf8');
const problems = [];
for (const bundle of bundles) {
  bundle.bundleId = bundleIdOf(pbxproj, bundle.target);
  const entitlements = bundle.entitlements ? parsePlist(readFileSync(bundle.entitlements, 'utf8')) : {};
  for (const problem of profileProblems(bundle.profile, { bundleId: bundle.bundleId, teamId, entitlements })) {
    problems.push(`The ${bundle.label}'s profile (${bundle.secret}) ${problem}.`);
  }
}
const [app, widget] = bundles;
if (!widget.bundleId.startsWith(`${app.bundleId}.`))
  problems.push(`the widget's bundle id ${widget.bundleId} is not under the app's ${app.bundleId}.`);
if (problems.length) fail(problems);

const home = process.env.HOME || homedir();
// Xcode 16 and later keep profiles in the first; the second is where earlier Xcode and Tauri put them.
const profileDirs = ['Library/Developer/Xcode/UserData/Provisioning Profiles', 'Library/MobileDevice/Provisioning Profiles'].map((dir) =>
  path.join(home, dir),
);
for (const bundle of bundles) {
  for (const dir of profileDirs) {
    mkdirSync(dir, { recursive: true });
    copyFileSync(bundle.file, path.join(dir, `${bundle.profile.UUID}.mobileprovision`));
  }
  pbxproj = setManualSigning(pbxproj, bundle.target, { identity, teamId, profile: bundle.profile.UUID });
}
writeFileSync(PBXPROJ, pbxproj);

const options = {
  method: 'app-store-connect',
  teamID: teamId,
  signingStyle: 'manual',
  signingCertificate: identity,
  provisioningProfiles: Object.fromEntries(bundles.map((bundle) => [bundle.bundleId, bundle.profile.UUID])),
  uploadSymbols: true,
  // The build number is stamped by set-ios-version.mjs; Xcode must not renumber it on upload.
  manageAppVersionAndBuildNumber: false,
};
writePlist(EXPORT_OPTIONS, { ...options, destination: 'export' });
writePlist(uploadOptions, { ...options, destination: 'upload' });
console.log(`Manual App Store signing set for ${bundles.map((bundle) => bundle.bundleId).join(' and ')}.`);
