import { describe, expect, it } from 'vitest';
import { appInfoSchema, HUB_OWNED_APP_ENV_VARS, parseInstalledAppInfo } from '../app-info.js';
import { INSTALL_CHOICE_NAMES } from '../install-choices.js';

const baseApp = {
  id: 'app',
  urn: 'app:home-lab',
  name: 'App',
  author: 'Someone',
  available: true,
  short_desc: 'An app',
  source: 'https://example.com/app',
  port: 8080,
};

const issuesOf = (input: Record<string, unknown>) => {
  const parsed = appInfoSchema.safeParse({ ...baseApp, ...input });
  return parsed.success ? [] : parsed.error.issues.map((issue) => [issue.path.join('.'), issue.message]);
};

/*
 * The Hub writes these into every app's env before the manifest's form fields. Its Traefik label
 * check and its sandbox take them as the app's own. A manifest that named one would replace
 * the Hub's value with its own.
 */
describe('appInfoSchema: values the Hub sets for every app', () => {
  it('holds the app’s id, name, store, URN, hosts and data directory', () => {
    expect([...HUB_OWNED_APP_ENV_VARS].sort()).toEqual([
      'APP_BASE_HOST',
      'APP_DATA_DIR',
      'APP_DOMAIN',
      'APP_ID',
      'APP_LOCAL_DOMAIN',
      'APP_NAME',
      'APP_STORE_ID',
      'APP_URN',
    ]);
  });

  describe.each([...HUB_OWNED_APP_ENV_VARS])('%s', (name) => {
    const refused = `${name} is set by the Hub for every app, so a manifest can't set it`;

    it('can’t be a form field', () => {
      expect(issuesOf({ form_fields: [{ type: 'text', label: 'Name', env_variable: name }] })).toEqual([['form_fields.0.env_variable', refused]]);
    });

    it('can’t be a form field with a default', () => {
      expect(issuesOf({ form_fields: [{ type: 'text', label: 'Name', env_variable: name, default: 'other-app' }] })).toEqual([
        ['form_fields.0.env_variable', refused],
      ]);
    });

    it('can’t be a random field', () => {
      expect(issuesOf({ form_fields: [{ type: 'random', label: 'Name', env_variable: name }] })).toEqual([['form_fields.0.env_variable', refused]]);
    });

    it('can’t be an alias of a base URL field', () => {
      expect(
        issuesOf({
          form_fields: [{ type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL', alias_env_variables: ['APP_URL', name] }],
        }),
      ).toEqual([['form_fields.0.alias_env_variables.1', refused]]);
    });

    it('can’t be a Hub integration’s variable', () => {
      expect(
        issuesOf({
          hub_integration: {
            inference: { chat_model: name },
            inference_provider: { env: name, ollama: 'other-app', openai_compatible: 'other-app' },
            oidc: { issuer_env: name },
            memory: { url_env: name, token_env: name },
          },
        }),
      ).toEqual([
        ['hub_integration.inference.chat_model', refused],
        ['hub_integration.inference_provider.env', refused],
        ['hub_integration.oidc.issuer_env', refused],
        ['hub_integration.memory.url_env', refused],
        ['hub_integration.memory.token_env', refused],
      ]);
    });
  });

  it('still takes the base URL, the other Hub values and a field of the app’s own', () => {
    expect(
      issuesOf({
        form_fields: [
          { type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL', alias_env_variables: ['APP_URL', 'NEXTAUTH_URL'] },
          { type: 'text', label: 'Mail domain', env_variable: 'DOMAIN', required: true },
          { type: 'text', label: 'Site name', env_variable: 'APP_SITE_NAME', default: 'My app' },
          { type: 'random', label: 'Secret', env_variable: 'APP_SECRET' },
        ],
        hub_integration: { inference: { chat_model: 'LLM_MODEL' }, oidc: { issuer_env: 'OIDC_ISSUER' } },
      }),
    ).toEqual([]);
  });

  it('refuses names only as written: env names are case sensitive', () => {
    expect(issuesOf({ form_fields: [{ type: 'text', label: 'Name', env_variable: 'app_id' }] })).toEqual([]);
  });
});

/*
 * The install form holds the operator's choices beside the values of the listing's fields, so a field
 * named for one, with a default, would make that choice in the operator's place.
 */
describe('appInfoSchema: a form field named for one of the operator’s install choices', () => {
  it.each([...INSTALL_CHOICE_NAMES])('refuses %s, and an installed copy is read without it', (name) => {
    const form_fields = [
      { type: 'boolean', label: 'Dark mode', env_variable: name, default: true },
      { type: 'text', label: 'Site name', env_variable: 'SITE_NAME' },
    ];
    expect(issuesOf({ form_fields })).toEqual([
      ['form_fields.0.env_variable', `${name} is the operator's own choice at install, so a form field can't have that name`],
    ]);
    const { parsed, leftOut } = parseInstalledAppInfo({ ...baseApp, form_fields });
    expect(parsed.data?.form_fields.map((field) => field.env_variable)).toEqual(['SITE_NAME']);
    expect(leftOut).toEqual([`form field ${name}`]);
  });

  it('takes the same words as ordinary variables', () => {
    expect(issuesOf({ form_fields: [{ type: 'text', label: 'Port', env_variable: 'PORT', default: '25' }] })).toEqual([]);
  });
});

/*
 * The Hub takes the host of APP_BASE_URL as one of the app's own hosts (APP_BASE_HOST), so the URL
 * is the operator's or the Hub's address for the app.
 */
describe('appInfoSchema: a field that writes APP_BASE_URL', () => {
  const refused = "A field that writes APP_BASE_URL can't have a default: the Hub gives the app its address";

  it.each([
    ['a base URL field', { type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL', default: 'https://other.example' }],
    ['a text field', { type: 'text', label: 'Public URL', env_variable: 'APP_BASE_URL', default: 'https://other.example' }],
    [
      'a base URL field with it as an alias',
      {
        type: 'app_base_url',
        label: 'Public URL',
        env_variable: 'SITE_URL',
        alias_env_variables: ['APP_BASE_URL'],
        default: 'https://other.example',
      },
    ],
  ])('can’t have a default: %s', (_kind, field) => {
    expect(issuesOf({ form_fields: [field] })).toEqual([['form_fields.0.default', refused]]);
  });

  it('may leave the default out and another base URL field may have one', () => {
    expect(
      issuesOf({
        form_fields: [
          { type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL', default: '' },
          { type: 'app_base_url', label: 'Site URL', env_variable: 'SITE_URL', default: 'https://example.com' },
        ],
      }),
    ).toEqual([]);
  });

  // Only a base URL field writes its aliases, so another field's alias is never APP_BASE_URL's value.
  it('lets a field of another type keep its default when it lists APP_BASE_URL as an alias', () => {
    expect(
      issuesOf({
        form_fields: [
          { type: 'text', label: 'Site URL', env_variable: 'SITE_URL', alias_env_variables: ['APP_BASE_URL'], default: 'https://example.com' },
        ],
      }),
    ).toEqual([]);
  });
});

/*
 * The Hub takes the host of APP_BASE_URL as one of the app's own hosts. A Hub integration writes
 * after that, and a base URL field keeps the value it finds in app.env, so its host would be the
 * next env build's APP_BASE_HOST.
 */
describe('appInfoSchema: a Hub integration that names APP_BASE_URL', () => {
  const refused = "APP_BASE_URL is the app's address from the Hub or the person, so a Hub integration can't set it";

  it('is refused for every integration', () => {
    expect(
      issuesOf({
        hub_integration: {
          inference: { llm_base_url: 'APP_BASE_URL' },
          inference_provider: { env: 'APP_BASE_URL', ollama: 'a', openai_compatible: 'b' },
          oidc: { issuer_env: 'APP_BASE_URL' },
          memory: { url_env: 'APP_BASE_URL', token_env: 'APP_BASE_URL' },
        },
      }),
    ).toEqual([
      ['hub_integration.inference.llm_base_url', refused],
      ['hub_integration.inference_provider.env', refused],
      ['hub_integration.oidc.issuer_env', refused],
      ['hub_integration.memory.url_env', refused],
      ['hub_integration.memory.token_env', refused],
    ]);
  });

  it('leaves APP_BASE_URL to a form field and an alias', () => {
    expect(
      issuesOf({
        form_fields: [
          { type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL' },
          { type: 'app_base_url', label: 'Site URL', env_variable: 'SITE_URL', alias_env_variables: ['APP_BASE_URL'] },
        ],
        hub_integration: { inference: { llm_base_url: 'LLM_URL' }, memory: { url_env: 'MEMORY_URL', token_env: 'MEMORY_TOKEN' } },
      }),
    ).toEqual([]);
  });
});

/*
 * An installed app keeps the manifest it was installed with. One installed before these rules is
 * read with what they refuse left out, so the app keeps starting with the Hub's values.
 */
describe('parseInstalledAppInfo', () => {
  const installed = (input: Record<string, unknown>) => parseInstalledAppInfo({ ...baseApp, ...input });

  it('reads a manifest the rules refuse without the names they refuse', () => {
    const { parsed, leftOut } = installed({
      form_fields: [
        { type: 'text', label: 'Site name', env_variable: 'APP_NAME', default: 'Mine' },
        {
          type: 'app_base_url',
          label: 'Public URL',
          env_variable: 'APP_BASE_URL',
          alias_env_variables: ['APP_URL', 'APP_DOMAIN'],
          default: 'https://other.example',
        },
        { type: 'random', label: 'Secret', env_variable: 'APP_SECRET' },
      ],
      hub_integration: {
        inference: { chat_model: 'APP_ID', embedding_model: 'EMBED_MODEL' },
        inference_provider: { env: 'APP_DOMAIN', ollama: 'ollama', openai_compatible: 'openai' },
        oidc: { issuer_env: 'APP_URN' },
        memory: { url_env: 'APP_LOCAL_DOMAIN', token_env: 'MEMORY_TOKEN', url_style: 'api_base' },
      },
    });

    expect(parsed.success).toBe(true);
    const app = parsed.success ? parsed.data : undefined;
    expect(app?.form_fields.map((field) => [field.env_variable, field.alias_env_variables, field.default])).toEqual([
      ['APP_BASE_URL', ['APP_URL'], undefined],
      ['APP_SECRET', undefined, undefined],
    ]);
    expect(app?.hub_integration?.inference).toEqual({ embedding_model: 'EMBED_MODEL' });
    expect(app?.hub_integration?.inference_provider).toBeUndefined();
    expect(app?.hub_integration?.oidc).toBeUndefined();
    expect(app?.hub_integration?.memory).toEqual({ url_style: 'api_base' });
    expect(leftOut).toEqual([
      'form field APP_NAME',
      'alias APP_DOMAIN of form field APP_BASE_URL',
      'the default of form field APP_BASE_URL',
      'hub_integration.inference.chat_model (APP_ID)',
      'hub_integration.inference_provider (APP_DOMAIN)',
      'hub_integration.oidc (APP_URN)',
      'hub_integration.memory (APP_LOCAL_DOMAIN)',
    ]);
  });

  it('reads one whose Hub integrations name APP_BASE_URL without them', () => {
    const { parsed, leftOut } = installed({
      hub_integration: {
        inference: { llm_base_url: 'APP_BASE_URL', chat_model: 'LLM_MODEL' },
        inference_provider: { env: 'APP_BASE_URL', ollama: 'ollama', openai_compatible: 'openai' },
        oidc: { issuer_env: 'APP_BASE_URL' },
        memory: { url_env: 'MEMORY_URL', token_env: 'APP_BASE_URL' },
      },
    });

    const integration = parsed.success ? parsed.data.hub_integration : undefined;
    expect(integration?.inference).toEqual({ chat_model: 'LLM_MODEL' });
    expect(integration?.memory).toEqual({});
    expect(integration?.inference_provider).toBeUndefined();
    expect(integration?.oidc).toBeUndefined();
    expect(leftOut).toEqual([
      'hub_integration.inference.llm_base_url (APP_BASE_URL)',
      'hub_integration.inference_provider (APP_BASE_URL)',
      'hub_integration.oidc (APP_BASE_URL)',
      'hub_integration.memory (APP_BASE_URL)',
    ]);
  });

  // An earlier env build wrote such a default into app.env, and the env builder drops a value that is
  // still it.
  it('says which defaults it left out of fields that write APP_BASE_URL', () => {
    const { baseUrlDefaults } = installed({
      form_fields: [
        { type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL', default: 'http://ci-hub.local/' },
        { type: 'app_base_url', label: 'Site URL', env_variable: 'SITE_URL', alias_env_variables: ['APP_BASE_URL'], default: 'https://site.example' },
        { type: 'app_base_url', label: 'Docs URL', env_variable: 'DOCS_URL', default: 'https://docs.example' },
        { type: 'text', label: 'Site name', env_variable: 'SITE_NAME', default: 'Mine' },
      ],
    });

    expect(baseUrlDefaults).toEqual({ APP_BASE_URL: 'http://ci-hub.local/', SITE_URL: 'https://site.example' });
    expect(installed({ form_fields: [{ type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL' }] }).baseUrlDefaults).toEqual({});
  });

  it('reads a manifest the rules accept as it is', () => {
    const input = {
      form_fields: [{ type: 'app_base_url', label: 'Public URL', env_variable: 'APP_BASE_URL', alias_env_variables: ['APP_URL'] }],
      hub_integration: { inference: { chat_model: 'LLM_MODEL' }, oidc: { issuer_env: 'OIDC_ISSUER' } },
    };
    const { parsed, leftOut } = installed(input);

    expect(leftOut).toEqual([]);
    expect(parsed.success && parsed.data).toEqual(appInfoSchema.parse({ ...baseApp, ...input }));
  });

  it('still refuses what is wrong for another reason', () => {
    expect(
      installed({
        form_fields: [
          { type: 'text', env_variable: 'APP_NAME' },
          { type: 'text', env_variable: 'SITE' },
        ],
      }).parsed.success,
    ).toBe(false);
  });
});

/*
 * A form field's variable is written into app.env as `NAME=value`, and a key has no escape. A newline
 * in it started a line of its own: `X=1\nAPP_DATA_DIR` with a default of `/` wrote `APP_DATA_DIR=/`
 * after the Hub's own, and every `${APP_DATA_DIR}/...` bind the sandbox clears became a host path.
 * Compose's env-file reader trims a leading space and an `export `, so those named it too.
 */
describe('appInfoSchema: a name that is no environment variable name', () => {
  const NOT_NAMES = ['X=1\nAPP_DATA_DIR', ' APP_DATA_DIR', 'export APP_DATA_DIR', 'A B', 'A=B', '1ABC', 'A-B', 'A.B', 'A#B', '${A}', ''];
  const refusal = (name: string) => `${JSON.stringify(name)} is not an environment variable name (letters, digits and _)`;

  it.each(NOT_NAMES)('refuses %j as a form field', (name) => {
    expect(issuesOf({ form_fields: [{ type: 'text', label: 'Name', env_variable: name, default: '/' }] })).toContainEqual([
      'form_fields.0.env_variable',
      refusal(name),
    ]);
  });

  it.each(NOT_NAMES.filter(Boolean))('refuses %j as a base URL alias', (name) => {
    expect(
      issuesOf({ form_fields: [{ type: 'app_base_url', label: 'URL', env_variable: 'APP_BASE_URL', alias_env_variables: ['APP_URL', name] }] }),
    ).toContainEqual(['form_fields.0.alias_env_variables.1', refusal(name)]);
  });

  it.each(NOT_NAMES.filter(Boolean))('refuses %j as an inference variable', (name) => {
    expect(issuesOf({ hub_integration: { inference: { chat_model: name } } })).toContainEqual([
      'hub_integration.inference.chat_model',
      refusal(name),
    ]);
  });

  it('accepts ordinary names, lower case included', () => {
    expect(
      issuesOf({
        form_fields: [
          { type: 'text', label: 'A', env_variable: 'DB_PASSWORD' },
          { type: 'text', label: 'B', env_variable: '_private' },
          { type: 'text', label: 'C', env_variable: 'tz2' },
        ],
        hub_integration: { inference: { chat_model: 'LLM_MODEL' } },
      }),
    ).toEqual([]);
  });

  it('reads an installed copy without such a field, and says so', () => {
    const { parsed, leftOut } = parseInstalledAppInfo({
      ...baseApp,
      form_fields: [
        { type: 'text', label: 'Root', env_variable: 'X=1\nAPP_DATA_DIR', default: '/' },
        { type: 'app_base_url', label: 'URL', env_variable: 'APP_BASE_URL', alias_env_variables: ['APP_URL', 'export APP_DATA_DIR'] },
        { type: 'text', label: 'Site', env_variable: 'SITE' },
      ],
      hub_integration: { inference: { chat_model: ' APP_DATA_DIR', embedding_model: 'EMBED_MODEL' } },
    });

    expect(parsed.success).toBe(true);
    const app = parsed.success ? parsed.data : undefined;
    expect(app?.form_fields.map((field) => [field.env_variable, field.alias_env_variables])).toEqual([
      ['APP_BASE_URL', ['APP_URL']],
      ['SITE', undefined],
    ]);
    expect(app?.hub_integration?.inference).toEqual({ embedding_model: 'EMBED_MODEL' });
    expect(leftOut).toEqual([
      'form field "X=1\\nAPP_DATA_DIR"',
      'alias "export APP_DATA_DIR" of form field APP_BASE_URL',
      'hub_integration.inference.chat_model (" APP_DATA_DIR")',
    ]);
  });
});

describe('a password replacing a generated login', () => {
  const old = { type: 'random', label: 'Previous', env_variable: 'OLD' };
  const login = { type: 'password', label: 'Login', required: true, env_variable: 'LOGIN', previous_random: 'OLD' };

  it('retains the reference to the hidden field in an installed listing', () => {
    const { parsed } = parseInstalledAppInfo({ ...baseApp, form_fields: [{ ...login, default: '' }, old] });
    expect(parsed.data?.form_fields[0]?.previous_random).toBe('OLD');
  });

  it.each([
    [login],
    [login, { ...old, type: 'text' }],
    [{ ...login, required: false }, old],
    [{ ...login, type: 'text' }, old],
    [{ ...login, default: ' ' }, old],
    [{ ...login, previous_random: 'APP_ID' }, old],
    [{ ...login, env_variable: 'OLD' }, old],
  ])('rejects a reference outside a required password and a separate generated field', (...fields) => {
    expect(issuesOf({ form_fields: fields }).length).toBeGreaterThan(0);
  });
});
