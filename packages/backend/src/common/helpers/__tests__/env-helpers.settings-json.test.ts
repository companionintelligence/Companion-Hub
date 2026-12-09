import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATA_DIR } from '@/common/constants';
import { slowDisk } from '@/tests/utils/slow-disk';
import { environmentWithoutSettingsFile, generateSystemEnvFile, writeSettingsJsonFile } from '../env-helpers';

// On the suite's memfs disk. The writes that overlap are held between their open and their bytes by
// `slowDisk`, which is the window two real writes can both truncate the file in.

const STATE_DIR = path.join(DATA_DIR, 'state');
const SETTINGS_PATH = path.join(STATE_DIR, 'settings.json');

/** A settings save writes the whole file, pretty-printed. */
const asWritten = (settings: Record<string, unknown>) => JSON.stringify(settings, null, 2);

const settingsFiles = () => fs.readdirSync(STATE_DIR).filter((name) => name.startsWith('settings.json'));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('writeSettingsJsonFile', () => {
  it('leaves one whole file when two writes overlap, never the shorter one over the end of the longer', async () => {
    fs.writeFileSync(SETTINGS_PATH, '{}');
    const longer = asWritten({
      ciHubApiKey: 'portal-device-key',
      inferenceModel: 'nemotron-3-nano:30b',
      inferenceEmbeddingModel: 'nomic-embed-text',
    });
    const shorter = asWritten({ ciHubApiKey: 'portal-device-key' });
    // Held alike, so the longer write, started first, also lands first.
    slowDisk(() => 5);

    await Promise.all([writeSettingsJsonFile(SETTINGS_PATH, longer), writeSettingsJsonFile(SETTINGS_PATH, shorter)]);

    expect([longer, shorter]).toContain(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    expect(settingsFiles()).toEqual(['settings.json']);
  });

  it('leaves the previous file as it was when a write fails part way', async () => {
    const previous = asWritten({ ciHubApiKey: 'portal-device-key' });
    fs.writeFileSync(SETTINGS_PATH, previous);
    // The disk fills up after the open, which has already truncated whatever it opened.
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file) => {
      await (await fs.promises.open(String(file), 'w')).close();
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    });

    await expect(writeSettingsJsonFile(SETTINGS_PATH, asWritten({ ciHubApiKey: 'portal-device-key', guestDashboard: true }))).rejects.toThrow(
      'ENOSPC',
    );

    expect(fs.readFileSync(SETTINGS_PATH, 'utf8')).toBe(previous);
    expect(settingsFiles()).toEqual(['settings.json']);
  });
});

describe('generateSystemEnvFile with a settings.json that does not parse', () => {
  const envBefore = { ...process.env };

  beforeEach(() => {
    process.env.CI_CLOUD_URL = 'https://cloud.example.com';
  });

  afterEach(() => {
    // The boot copies what it resolved into process.env.
    for (const key of Object.keys(process.env)) {
      if (!(key in envBefore)) delete process.env[key];
    }
    Object.assign(process.env, envBefore);
  });

  const keptCopies = () => settingsFiles().filter((name) => name.startsWith('settings.json.corrupt-'));

  it('boots on the complete object a torn write left at the start of the file, and keeps the whole file beside it', async () => {
    const lastWrite = asWritten({ ciHubApiKey: 'portal-device-key', portalDomain: 'ci0.pw', guestDashboard: true });
    // What two overlapping saves left on a Windows 11 Hub: the shorter write, then the end of the longer one.
    const torn = `${lastWrite}  "inferenceModel": "nemotron-3-nano:30b",\n  "inferenceEmbeddingModel": "nomic-embed-text"\n}`;
    fs.writeFileSync(SETTINGS_PATH, torn);

    const env = await generateSystemEnvFile();

    // Still paired, on the zone Portal assigned, with the rest of the last save applied.
    expect(env.get('DOMAIN')).toBe('ci0.pw');
    expect(env.get('GUEST_DASHBOARD')).toBe('true');
    expect(fs.readFileSync(SETTINGS_PATH, 'utf8')).toBe(lastWrite);
    expect(keptCopies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(STATE_DIR, keptCopies()[0]), 'utf8')).toBe(torn);
  });

  it('boots on an empty settings.json when the file holds no complete object, and keeps the file beside it', async () => {
    const cutOff = '{\n  "ciHubApiKey": "portal-dev';
    fs.writeFileSync(SETTINGS_PATH, cutOff);

    await expect(generateSystemEnvFile()).resolves.toBeInstanceOf(Map);

    expect(fs.readFileSync(SETTINGS_PATH, 'utf8')).toBe('{}');
    expect(keptCopies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(STATE_DIR, keptCopies()[0]), 'utf8')).toBe(cutOff);
  });

  it('boots on a settings.json saved with a byte order mark, and writes it back without one', async () => {
    // What Notepad's "UTF-8 with BOM" and PowerShell 5's Set-Content -Encoding UTF8 write.
    const saved = asWritten({ ciHubApiKey: 'portal-device-key', portalDomain: 'ci0.pw' });
    fs.writeFileSync(SETTINGS_PATH, `${String.fromCharCode(0xfeff)}${saved}`);

    const env = await generateSystemEnvFile();

    expect(env.get('DOMAIN')).toBe('ci0.pw');
    expect(fs.readFileSync(SETTINGS_PATH, 'utf8')).toBe(saved);
    expect(keptCopies()).toHaveLength(0);
  });

  it('keeps error reporting off when the opt-out is in the part of the file that was lost', async () => {
    const cutOff = '{\n  "allowErrorMonitoring": false,\n  "ciHubApiKey": "portal-dev';
    fs.writeFileSync(SETTINGS_PATH, cutOff);

    await generateSystemEnvFile();

    expect(JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))).toEqual({ allowErrorMonitoring: false });
  });

  it('boots, and leaves the file in place, when it cannot keep a copy of it', async () => {
    const cutOff = '{\n  "ciHubApiKey": "portal-dev';
    fs.writeFileSync(SETTINGS_PATH, cutOff);
    // A full disk is a likely reason the file was cut off in the first place.
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (file, ...rest) => {
      if (String(file).includes('.corrupt-')) {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return writeFile(file, ...rest);
    });

    await expect(generateSystemEnvFile()).resolves.toBeInstanceOf(Map);

    expect(fs.readFileSync(SETTINGS_PATH, 'utf8')).toBe(cutOff);
    expect(keptCopies()).toHaveLength(0);
  });
});

// Boot puts the saved General settings into process.env, so once it has run this is the only record
// of what they are without settings.json, which a factory reset leaves.
describe('generateSystemEnvFile: the General settings without settings.json', () => {
  const envBefore = { ...process.env };
  const GENERAL_KEYS = [
    'TZ',
    'LOG_LEVEL',
    'GUEST_DASHBOARD',
    'MAX_BACKUPS',
    'THEME_COLOR',
    'LOCAL_DOMAIN',
    'CI_HUB_APP_DATA_PATH',
    'QUEUE_TIMEOUT_IN_MINUTES',
  ];

  beforeEach(() => {
    process.env.CI_CLOUD_URL = 'https://cloud.example.com';
    for (const key of GENERAL_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envBefore)) delete process.env[key];
    }
    Object.assign(process.env, envBefore);
  });

  it('notes what each one resolves to with no saved value, while the boot applies the saved ones', async () => {
    // The zone a boot falls back on without a saved one: the data env file's here, rather than the host's.
    fs.writeFileSync(path.join(DATA_DIR, '.env'), 'ROOT_FOLDER_HOST=/opt/ci-hub\nTZ=Europe/Paris\n');
    fs.writeFileSync(
      SETTINGS_PATH,
      asWritten({
        timeZone: 'Pacific/Chatham',
        guestDashboard: true,
        maxBackups: 7,
        logLevel: 'debug',
        themeColor: 'purple',
        localDomain: 'home.lan',
        appDataPath: '/srv/hub-data',
        eventsTimeout: 30,
      }),
    );

    const env = await generateSystemEnvFile();

    const applied = {
      TZ: 'Pacific/Chatham',
      GUEST_DASHBOARD: 'true',
      MAX_BACKUPS: '7',
      LOG_LEVEL: 'debug',
      THEME_COLOR: 'purple',
      LOCAL_DOMAIN: 'home.lan',
      CI_HUB_APP_DATA_PATH: '/srv/hub-data',
      QUEUE_TIMEOUT_IN_MINUTES: '30',
    };
    expect(Object.fromEntries(env)).toMatchObject(applied);
    expect(process.env).toMatchObject(applied);
    expect(Object.fromEntries(environmentWithoutSettingsFile())).toMatchObject({
      TZ: 'Europe/Paris',
      GUEST_DASHBOARD: 'false',
      MAX_BACKUPS: '0',
      LOG_LEVEL: 'info',
      THEME_COLOR: 'blue',
      LOCAL_DOMAIN: 'localhost',
      CI_HUB_APP_DATA_PATH: '/opt/ci-hub',
      QUEUE_TIMEOUT_IN_MINUTES: '5',
    });
  });

  it('notes the value from the environment the Hub started with, which a saved one never overrides', async () => {
    process.env.GUEST_DASHBOARD = 'true';
    fs.writeFileSync(SETTINGS_PATH, asWritten({ guestDashboard: false }));

    const env = await generateSystemEnvFile();

    expect(env.get('GUEST_DASHBOARD')).toBe('true');
    expect(environmentWithoutSettingsFile().get('GUEST_DASHBOARD')).toBe('true');
  });
});
