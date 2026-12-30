import * as yaml from 'yaml';

/**
 * What the Hub may write into Traefik's dynamic folder.
 *
 * ⚠ TRAEFIK READS THE FOLDER WHOLE. One value it can't read in one file and it takes no route from any
 * of them, every other app's and the Hub's own included (measured on v3.6.12). apps.yml carries what
 * apps put in their labels, so an app's mistake must be left out here rather than found by Traefik.
 */

/** What Traefik reads an option as. A string holding any of these is how a label gives it. */
type Option = 'string' | 'list' | 'bool' | 'int' | 'duration' | 'stringMap' | 'intMap' | Options;
interface Options {
  /** Traefik takes `true` or `false` in place of the options (`label:"allowEmpty"`). */
  allowEmpty?: true;
  options: Readonly<Record<string, Option>>;
}
const group = (options: Options['options'], allowEmpty?: true): Options => ({ options, allowEmpty });

const IP_STRATEGY = group({ depth: 'int', excludedIPs: 'list', ipv6Subnet: 'int' }, true);
const SOURCE_CRITERION = group({ ipStrategy: IP_STRATEGY, requestHeaderName: 'string', requestHost: 'bool' });
const CERTIFICATE_NAME: Options['options'] = {
  country: 'bool',
  province: 'bool',
  locality: 'bool',
  organization: 'bool',
  commonName: 'bool',
  serialNumber: 'bool',
  domainComponent: 'bool',
};

/**
 * Every HTTP middleware of Traefik v3.6 with its options, from `pkg/config/dynamic/middlewares.go`.
 * A newer Traefik's option missing here takes away only the routes that use it, so add it when raising
 * the version. `forwardAuth` and `plugin` are left out: an app may not use the first
 * (`collectTraefikLabelIssues`) and the Hub's Traefik has no plugins.
 */
const MIDDLEWARES = group({
  addPrefix: group({ prefix: 'string' }),
  basicAuth: group({ users: 'list', usersFile: 'string', realm: 'string', removeHeader: 'bool', headerField: 'string' }),
  buffering: group({
    maxRequestBodyBytes: 'int',
    memRequestBodyBytes: 'int',
    maxResponseBodyBytes: 'int',
    memResponseBodyBytes: 'int',
    retryExpression: 'string',
  }),
  chain: group({ middlewares: 'list' }),
  circuitBreaker: group({
    expression: 'string',
    checkPeriod: 'duration',
    fallbackDuration: 'duration',
    recoveryDuration: 'duration',
    responseCode: 'int',
  }),
  compress: group(
    { excludedContentTypes: 'list', includedContentTypes: 'list', minResponseBodyBytes: 'int', encodings: 'list', defaultEncoding: 'string' },
    true,
  ),
  contentType: group({ autoDetect: 'bool' }, true),
  digestAuth: group({ users: 'list', usersFile: 'string', realm: 'string', removeHeader: 'bool', headerField: 'string' }),
  errors: group({ status: 'list', statusRewrites: 'intMap', service: 'string', query: 'string' }),
  grpcWeb: group({ allowOrigins: 'list' }),
  headers: group({
    customRequestHeaders: 'stringMap',
    customResponseHeaders: 'stringMap',
    accessControlAllowCredentials: 'bool',
    accessControlAllowHeaders: 'list',
    accessControlAllowMethods: 'list',
    accessControlAllowOriginList: 'list',
    accessControlAllowOriginListRegex: 'list',
    accessControlExposeHeaders: 'list',
    accessControlMaxAge: 'int',
    addVaryHeader: 'bool',
    allowedHosts: 'list',
    hostsProxyHeaders: 'list',
    sslProxyHeaders: 'stringMap',
    stsSeconds: 'int',
    stsIncludeSubdomains: 'bool',
    stsPreload: 'bool',
    forceSTSHeader: 'bool',
    frameDeny: 'bool',
    customFrameOptionsValue: 'string',
    contentTypeNosniff: 'bool',
    browserXssFilter: 'bool',
    customBrowserXSSValue: 'string',
    contentSecurityPolicy: 'string',
    contentSecurityPolicyReportOnly: 'string',
    publicKey: 'string',
    referrerPolicy: 'string',
    permissionsPolicy: 'string',
    isDevelopment: 'bool',
    featurePolicy: 'string',
    sslRedirect: 'bool',
    sslTemporaryRedirect: 'bool',
    sslHost: 'string',
    sslForceHost: 'bool',
  }),
  inFlightReq: group({ amount: 'int', sourceCriterion: SOURCE_CRITERION }),
  ipAllowList: group({ sourceRange: 'list', ipStrategy: IP_STRATEGY, rejectStatusCode: 'int' }),
  ipWhiteList: group({ sourceRange: 'list', ipStrategy: IP_STRATEGY }),
  passTLSClientCert: group({
    pem: 'bool',
    info: group({
      notAfter: 'bool',
      notBefore: 'bool',
      sans: 'bool',
      serialNumber: 'bool',
      subject: group({ ...CERTIFICATE_NAME, organizationalUnit: 'bool' }),
      issuer: group(CERTIFICATE_NAME),
    }),
  }),
  rateLimit: group({
    average: 'int',
    period: 'duration',
    burst: 'int',
    sourceCriterion: SOURCE_CRITERION,
    redis: group({
      endpoints: 'list',
      tls: group({ ca: 'string', cert: 'string', key: 'string', insecureSkipVerify: 'bool' }),
      username: 'string',
      password: 'string',
      db: 'int',
      poolSize: 'int',
      minIdleConns: 'int',
      maxActiveConns: 'int',
      readTimeout: 'duration',
      writeTimeout: 'duration',
      dialTimeout: 'duration',
    }),
  }),
  redirectRegex: group({ regex: 'string', replacement: 'string', permanent: 'bool' }),
  redirectScheme: group({ scheme: 'string', port: 'string', permanent: 'bool' }),
  replacePath: group({ path: 'string' }),
  replacePathRegex: group({ regex: 'string', replacement: 'string' }),
  retry: group({ attempts: 'int', initialInterval: 'duration' }),
  stripPrefix: group({ prefixes: 'list', forceSlash: 'bool' }),
  stripPrefixRegex: group({ regex: 'list' }),
});

/** What Go's `strconv.ParseBool` takes. */
const GO_BOOL = /^(?:1|0|t|f|T|F|true|false|TRUE|FALSE|True|False)$/;
/** What `strconv.ParseInt` takes, kept shorter than an int64 can hold. */
const GO_INT = /^[+-]?\d{1,18}$/;
/** What `time.ParseDuration` takes, or plain seconds. Six digits a unit stay well inside an int64 of nanoseconds. */
const GO_DURATION = /^(?:\d{1,9}|(?:\d{1,6}(?:\.\d{1,9})?(?:ns|us|ms|s|m|h))+)$/;

const isGroup = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The first option in `value` Traefik couldn't read, as a label spells it from `path` on, or `undefined`. */
function unreadable(value: unknown, option: Option | undefined, path: string): string | undefined {
  if (option === undefined) return path;
  if (typeof option === 'object') {
    if (!isGroup(value)) return option.allowEmpty && GO_BOOL.test(String(value)) ? undefined : path;
    // Traefik reads option names without regard to case.
    const byName = new Map(Object.entries(option.options).map(([name, kind]) => [name.toLowerCase(), kind]));
    for (const [name, inner] of Object.entries(value)) {
      const found = unreadable(inner, byName.get(name.toLowerCase()), `${path}.${name}`);
      if (found) return found;
    }
    return undefined;
  }
  if (option === 'stringMap' || option === 'intMap') {
    if (!isGroup(value)) return path;
    const kind = option === 'intMap' ? 'int' : 'string';
    for (const [name, inner] of Object.entries(value)) {
      const found = unreadable(inner, kind, `${path}.${name}`);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== 'string') return path;
  const readable =
    option === 'bool' ? GO_BOOL.test(value) : option === 'int' ? GO_INT.test(value) : option === 'duration' ? GO_DURATION.test(value) : true;
  return readable ? undefined : path;
}

/** The option of a middleware Traefik couldn't read, as in `headers.stsSeconds`. `undefined` when it can read them all. */
export function unreadableMiddlewareOption(middleware: Record<string, unknown>): string | undefined {
  return unreadable(middleware, MIDDLEWARES, '')?.replace(/^\./, '');
}

/**
 * Traefik runs each file in the folder as a Go template before it reads the YAML, and a template can
 * read Traefik's environment. The Hub writes none, so every `{{` in a value is text, and this template
 * prints it as that.
 */
const LITERAL_BRACES = '{{`{{`}}';

/** `config` as a file for Traefik's dynamic folder. */
export function toTraefikFile(config: unknown): string {
  // No folded lines: a line break inside the braces would be part of the template.
  const content = yaml.stringify(config, { indent: 2, lineWidth: 0 }).replaceAll('{{', LITERAL_BRACES);
  return content.endsWith('\n') ? content : `${content}\n`;
}

/** What {@link toTraefikFile} wrote. Throws when it is no YAML. */
export function parseTraefikFile(content: string): unknown {
  return yaml.parse(content.replaceAll(LITERAL_BRACES, '{{'));
}
