import fs from 'node:fs';
import dotenv from 'dotenv';

/**
 * MCP is on unless the operator sets MCP_ENABLED=false. AppModule uses this check to choose between
 * McpModule and McpDisabledModule. The file imports nothing from the app, so a test can load it
 * without the app.
 *
 * AppModule makes that choice when it is imported, before ConfigurationService loads the Hub's env
 * file into process.env. A container whose environment lacks the file's values (compose skipped its
 * `env_file`) still has the file mounted, so it is read here as well. `false` in either place turns
 * MCP off.
 */
export function isMcpEnabled(env: NodeJS.ProcessEnv, dataEnvFile?: string): boolean {
  if (env.MCP_ENABLED === 'false') return false;
  return dataEnvFile === undefined || readEnvFileValue(dataEnvFile, 'MCP_ENABLED') !== 'false';
}

function readEnvFileValue(file: string, key: string): string | undefined {
  try {
    return dotenv.parse(fs.readFileSync(file))[key];
  } catch {
    // Missing on a host-side run. An unreadable file stops the boot elsewhere (generateSystemEnvFile).
    return undefined;
  }
}
