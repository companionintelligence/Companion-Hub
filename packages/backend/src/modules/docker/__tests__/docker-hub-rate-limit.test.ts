import { describe, expect, it } from 'vitest';
import { isDockerHubRateLimitError } from '../docker-hub-rate-limit';

const SENTENCE = 'You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit';

/** From Docker Engine 28.0 and 29.10, whose two image stores word a registry's 429 differently, and from Compose. Names and digests are shortened. */
const DOCKER_HUB_REFUSALS = [
  [
    "the Hub's download, containerd store",
    'Failed to pull image limited/app:1: (HTTP code 500) server error - unknown: failed to resolve reference "docker.io/limited/app:1": unexpected status from HEAD request to https://registry-1.docker.io/v2/limited/app/manifests/1: 429 Too Many Requests ',
  ],
  [
    "the Hub's download, containerd store, refused by the token server",
    'Failed to pull image limited/app:1: (HTTP code 500) server error - unknown: failed to resolve reference "docker.io/limited/app:1": failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://auth.docker.io/token?scope=repository%3Alimited%2Fapp%3Apull&service=registry.docker.io: 429 Too Many Requests ',
  ],
  ["the Hub's download, containerd store, refused in the stream", `Failed to pull image limited/app:1: error from registry: ${SENTENCE}`],
  ["the Hub's download, classic store", `Failed to pull image limited/app:1: (HTTP code 429) unexpected - toomanyrequests: ${SENTENCE} `],
  [
    "the Hub's download, classic store, signed in",
    "Failed to pull image limited/app:1: (HTTP code 429) unexpected - toomanyrequests: You have reached your pull rate limit as 'someone': dckr_jti_x. You may increase the limit by upgrading. https://www.docker.com/increase-rate-limit ",
  ],
  [
    "the Hub's download, classic store, with no registry in Docker's words",
    'Failed to pull image nginx:1.29: (HTTP code 429) unexpected - toomanyrequests: Too Many Requests (HAP429).\n ',
  ],
  [
    'the same for an image that names Docker Hub',
    'Failed to pull image docker.io/library/nginx:1.29: (HTTP code 429) unexpected - toomanyrequests: Too Many Requests (HAP429).\n ',
  ],
  [
    "the Hub's download, classic store of Engine 28, for an answer without an error code",
    'Failed to pull image limited/app:1: (HTTP code 500) server error - error parsing HTTP 429 response body: no error details found in HTTP response body: "{\\"detail\\":\\"Rate limit exceeded\\"}" ',
  ],
  [
    'compose, containerd store',
    'app Error unknown: failed to resolve reference "docker.io/limited/app:1": unexpected status from HEAD request to https://registry-1.docker.io/v2/limited/app/manifests/1: 429 Too Many Requests\nError response from daemon: unknown: failed to resolve reference "docker.io/limited/app:1": unexpected status from HEAD request to https://registry-1.docker.io/v2/limited/app/manifests/1: 429 Too Many Requests',
  ],
  [
    'compose, containerd store, while copying the manifest',
    'unknown: failed to copy: httpReadSeeker: failed open: unexpected status from GET request to https://registry-1.docker.io/v2/limited/app/manifests/sha256:269bc0: 429 Too Many Requests',
  ],
  [
    'compose, containerd store of Engine 28, while copying the manifest',
    `failed to copy: httpReadSeeker: failed open: unexpected status code https://registry-1.docker.io/v2/limited/app/manifests/sha256:f1caaa: 429 Too Many Requests - Server message: toomanyrequests: ${SENTENCE}`,
  ],
  ['compose, containerd store, in the words of Docker Hub', `error from registry: ${SENTENCE}`],
  ['compose, classic store', `app Error toomanyrequests: ${SENTENCE}\nError response from daemon: toomanyrequests: ${SENTENCE}`],
  [
    'compose, classic store, with the older sentence',
    'Error response from daemon: toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading: https://www.docker.com/increase-rate-limits',
  ],
  [
    'compose, classic store, refused by Docker Hub without its sentence',
    'Error response from daemon: Head "https://registry-1.docker.io/v2/limited/app/manifests/1": toomanyrequests: Too Many Requests\n',
  ],
  [
    'compose, classic store of Engine 28, refused by the token server without an error code',
    'Error response from daemon: Head "https://registry-1.docker.io/v2/limited/app/manifests/1": error parsing HTTP 429 response body: no error details found in HTTP response body: "{\\"message\\":\\"slow down\\"}"',
  ],
] as const;

const OTHER_REGISTRY_REFUSALS = [
  [
    'ghcr.io, containerd store',
    'Failed to pull image ghcr.io/limited/app:1: (HTTP code 500) server error - unknown: failed to resolve reference "ghcr.io/limited/app:1": unexpected status from HEAD request to https://ghcr.io/v2/limited/app/manifests/1: 429 Too Many Requests ',
  ],
  [
    'ghcr.io, classic store',
    'Failed to pull image ghcr.io/limited/app:1: (HTTP code 429) unexpected - toomanyrequests: retry-after: 352.942µs, allowed: 44000/minute ',
  ],
  [
    'ghcr.io, classic store of Engine 28, for an answer without an error code',
    'Failed to pull image ghcr.io/limited/app:1: (HTTP code 500) server error - error parsing HTTP 429 response body: unexpected end of JSON input: "" ',
  ],
  [
    'public.ecr.aws, classic store',
    'Failed to pull image public.ecr.aws/limited/app:1: (HTTP code 429) unexpected - toomanyrequests: Rate exceeded ',
  ],
  ['ghcr.io through compose', 'Error response from daemon: Head "https://ghcr.io/v2/limited/app/manifests/1": toomanyrequests: Too Many Requests\n'],
  ['compose with no registry named', 'Error response from daemon: toomanyrequests: retry-after: 352.942µs, allowed: 44000/minute'],
  [
    'a registry on the network, by name and port',
    'Failed to pull image nas:5000/app:1: (HTTP code 429) unexpected - toomanyrequests: Too Many Requests ',
  ],
  [
    "a registry that passes on Docker Hub's sentence",
    `Failed to pull image registry.example/app:1: (HTTP code 429) unexpected - toomanyrequests: ${SENTENCE} `,
  ],
  [
    'a mirror of Docker Hub',
    'Failed to pull image limited/app:1: (HTTP code 500) server error - unknown: failed to resolve reference "docker.io/limited/app:1": unexpected status from HEAD request to https://mirror.example/v2/limited/app/manifests/1?ns=docker.io: 429 Too Many Requests ',
  ],
  [
    'a mirror of Docker Hub on the network, without encryption',
    'Failed to pull image limited/app:1: (HTTP code 500) server error - unknown: failed to resolve reference "docker.io/limited/app:1": unexpected status from HEAD request to http://nas:5000/v2/limited/app/manifests/1?ns=docker.io: 429 Too Many Requests ',
  ],
] as const;

const OTHER_FAILURES = [
  [
    'an image that is not there, with 429 in its digest',
    'Failed to pull image missing/app@sha256:429a: (HTTP code 404) unexpected - failed to resolve reference "docker.io/missing/app@sha256:429a": docker.io/missing/app@sha256:429a: not found ',
  ],
  [
    'Docker Hub being down',
    'Failed to pull image app:1: (HTTP code 500) server error - unknown: failed to resolve reference "docker.io/library/app:1": unexpected status from HEAD request to https://registry-1.docker.io/v2/library/app/manifests/1: 503 Service Unavailable ',
  ],
  ['an app that answers 429 itself', 'Update failed health probe: http://10.128.3.2:8080/ answered 429 Too Many Requests'],
] as const;

describe('isDockerHubRateLimitError', () => {
  it.each(DOCKER_HUB_REFUSALS)('recognizes %s', (_from, message) => {
    expect(isDockerHubRateLimitError(new Error(message))).toBe(true);
  });

  it.each(OTHER_REGISTRY_REFUSALS)('does not call it Docker Hub when the refusal comes from %s', (_from, message) => {
    expect(isDockerHubRateLimitError(new Error(message))).toBe(false);
  });

  it.each(OTHER_FAILURES)('does not take %s for a limit', (_failure, message) => {
    expect(isDockerHubRateLimitError(new Error(message))).toBe(false);
  });
});
