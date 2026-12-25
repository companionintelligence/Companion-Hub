import { Test, TestingModule } from '@nestjs/testing';
import { EnvUtils } from '../env.utils';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import webpush from 'web-push';

vi.mock('node:fs');
vi.mock('node:os');
vi.mock('web-push', () => ({
  default: {
    generateVAPIDKeys: vi.fn(),
  },
}));

describe('EnvUtils', () => {
  let service: EnvUtils;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [EnvUtils],
    }).compile();

    service = module.get<EnvUtils>(EnvUtils);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('generateVapidKeys', () => {
    it('should return public and private keys', () => {
      (webpush.generateVAPIDKeys as any).mockReturnValue({
        publicKey: 'pub',
        privateKey: 'priv',
      });

      const result = service.generateVapidKeys();
      expect(result).toEqual({ publicKey: 'pub', privateKey: 'priv' });
    });
  });

  describe('getArchitecture', () => {
    it('should return amd64 for x64', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(os, 'arch').mockReturnValue('x64');
      expect(service.getArchitecture()).toBe('amd64');
    });

    it('should return arm64 for arm64', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(os, 'arch').mockReturnValue('arm64');
      expect(service.getArchitecture()).toBe('arm64');
    });

    it('should prefer host probe arch over container os.arch', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({ cpuArch: 'arm64' }));
      vi.spyOn(os, 'arch').mockReturnValue('x64');
      expect(service.getArchitecture()).toBe('arm64');
    });

    it('should throw for unsupported architecture', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(os, 'arch').mockReturnValue('mips' as any);
      expect(() => service.getArchitecture()).toThrow('Unsupported architecture');
    });
  });

  describe('createRandomString', () => {
    it('should generate a string based on seed using hex encoding', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('mock-seed');

      const result = service.createRandomString('app-a:store', 'test-name', 10);
      expect(result).toMatch(/^[0-9a-f]{10}$/);
      expect(service.createRandomString('app-a:store', 'test-name', 10)).toBe(result);
    });

    it('gives two apps different values for the same variable', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('mock-seed');

      const a = service.createRandomString('app-a:ci-marketplace', 'DB_PASSWORD', 32);
      const b = service.createRandomString('app-b:ci-marketplace', 'DB_PASSWORD', 32);
      // Same app name from another store is another app.
      const c = service.createRandomString('app-a:someone-else', 'DB_PASSWORD', 32);
      expect(new Set([a, b, c]).size).toBe(3);
    });

    it('is no longer sha256(name + seed), which any app could match with another', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('mock-seed');

      const legacy = crypto
        .createHash('sha256')
        .update('DB_PASSWORD' + 'mock-seed')
        .digest('hex')
        .substring(0, 32);
      expect(service.createRandomString('app-a:ci-marketplace', 'DB_PASSWORD', 32)).not.toBe(legacy);
    });

    it('cuts base64 output to the requested number of bytes', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('mock-seed');

      const value = service.createRandomString('app-a:store', 'KEY', 24, 'base64');
      expect(Buffer.from(value, 'base64')).toHaveLength(24);
    });

    it('should throw if seed file missing', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      expect(() => service.createRandomString('app-a:store', 'test', 10)).toThrow('Seed file not found');
    });
  });

  describe('deriveEntropy', () => {
    it('should return derived entropy', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('mock-seed');

      const result = service.deriveEntropy('input-entropy');
      expect(result).toBeDefined();
      expect(typeof result).toBe('string');
    });
  });

  describe('envMapToString', () => {
    it('should convert map to string', () => {
      const map = new Map();
      map.set('KEY1', 'VALUE1');
      map.set('KEY2', 'VALUE2');

      const result = service.envMapToString(map);
      expect(result).toContain('KEY1=VALUE1');
      expect(result).toContain('KEY2=VALUE2');
    });

    it('should write an empty value rather than throw when a resolver hands back undefined', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const map = new Map<string, string>();
      map.set('KEY1', 'VALUE1');
      map.set('TZ', undefined as unknown as string);

      // A TypeError here is a boot-killer: this runs in bootstrap before anything is up.
      let result = '';
      expect(() => {
        result = service.envMapToString(map);
      }).not.toThrow();

      // Assert exactly. `toContain('TZ=')` would also be satisfied by the line `TZ=undefined`,
      // which is precisely the bug — that value gets injected into every app container.
      expect(result).toBe('KEY1=VALUE1\nTZ=');
      // Coercion must not be silent — the writer that produced the bad value needs to be findable.
      // The warning names the key, never the value (env values are secrets).
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'TZ'"));

      warn.mockRestore();
    });

    it('should stringify a non-string value rather than throw', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const map = new Map<string, string>();
      map.set('PORT', 8080 as unknown as string);
      map.set('ENABLED', true as unknown as string);

      // `?? ''` alone would not save us here: a number has no `.replace`.
      let result = '';
      expect(() => {
        result = service.envMapToString(map);
      }).not.toThrow();

      expect(result).toBe('PORT=8080\nENABLED=true');
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('8080'));

      warn.mockRestore();
    });
  });

  describe('envStringToMap', () => {
    it('should convert string to map', () => {
      const envString = `
      KEY1=VALUE1
      # Comment
      KEY2=VALUE2
      
      `;
      const map = service.envStringToMap(envString);
      expect(map.get('KEY1')).toBe('VALUE1');
      expect(map.get('KEY2')).toBe('VALUE2');
      expect(map.size).toBe(2);
    });

    it.each([
      ['export KEY=VALUE', 'KEY', 'VALUE'],
      ['export   KEY=VALUE', 'KEY', 'VALUE'],
      ['export\tKEY=VALUE', 'KEY', 'VALUE'],
      ['  export KEY=VALUE  ', 'KEY', 'VALUE'],
      ['export KEY = VALUE', 'KEY', 'VALUE'],
      ['export KEY=true      # leave the pool entirely', 'KEY', 'true      # leave the pool entirely'],
      ['export KEY="VALUE"', 'KEY', '"VALUE"'],
      ['export KEY=VALUE\r', 'KEY', 'VALUE'],
    ])('reads %j as Compose does, with the name and no keyword', (line, key, value) => {
      const map = service.envStringToMap(`${line}\n`);
      expect([...map]).toEqual([[key, value]]);
    });

    it('takes a name that only starts with the word export, or is that word, as it is', () => {
      const map = service.envStringToMap('exportKEY=one\nexport=two\nexport export=three\nexported_at=four');
      expect(Object.fromEntries(map)).toEqual({ exportKEY: 'one', export: 'three', exported_at: 'four' });
    });

    it('ignores an export line that is commented out or has no value', () => {
      const map = service.envStringToMap('# export KEY=VALUE\nexport KEY2\nexport KEY3=\nexport');
      expect(map.size).toBe(0);
    });

    it('keeps a line without a value when asked to', () => {
      const map = service.envStringToMap('KEY1=\nexport KEY2= \nKEY3\n#KEY4=\n=VALUE\nKEY5=VALUE', { keepEmpty: true });
      expect(Object.fromEntries(map)).toEqual({ KEY1: '', KEY2: '', KEY5: 'VALUE' });
    });

    it('reads every off switch the same with and without the keyword', () => {
      const lines = [
        'HUB_POOL_USER_DISABLED=true  # leave the pool entirely',
        'HUB_POOL_OUTBOUND_DISABLED=true',
        'HUB_POOL_INBOUND_DISABLED=true',
        'HUB_POOL_THROUGHPUT_PLACEMENT=off',
        'HUB_POOL_CONTENTION_PLACEMENT=off',
        'HUB_ORG_ACCESS="off"',
        'CI_LOCAL_ONLY=true',
        'CI_TELEMETRY=off # no reports',
        'SENTRY_ENABLE_METRICS=false',
        'SENTRY_ENABLE_LOGS=false',
        'SENTRY_TRACES_SAMPLE_RATE=0',
        'TAILSCALE_SERVE_USER_DISABLED=true',
        'CI_HUB_INFERENCE_SUPERVISION_DISABLED=true',
        'AGENT_WEBHOOK_ENABLED=false',
        'DEMO_MODE=true',
        'DISABLE_PASSWORD_RESET=true',
        'MCP_ENABLED=false',
      ];
      expect(service.envStringToMap(lines.map((line) => `export ${line}`).join('\n'))).toEqual(service.envStringToMap(lines.join('\n')));
    });

    it('rewrites an exported line without the keyword', () => {
      expect(service.envMapToString(service.envStringToMap('export KEY=VALUE'))).toBe('KEY=VALUE');
    });
  });
});
