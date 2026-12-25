/**
 * A registry's "too many requests", as Docker passes it on. The classic image store gives the
 * registry's error code, or the HTTP status of an answer it can't read. The containerd store gives the
 * HTTP status or only Docker Hub's sentence. A bare `429` is not enough, since an image digest can hold one.
 */
const TOO_MANY_REQUESTS = /toomanyrequests|429 too many requests|http 429 response|pull rate limit/i;

/** The host in the request that was refused, when Docker names it: `https://ghcr.io/v2/org/app/manifests/1: 429 Too Many Requests`. */
const REFUSED_REQUEST_HOST = /https?:\/\/([^/\s"]+)\/.*?(?:toomanyrequests|429 too many requests|http 429 response)/i;

/** The image in the error `DockerService.pullImages` throws. */
const PULLED_IMAGE = /^Failed to pull image (\S+): /;

/** The registry an image reference starts with. `nginx` and `org/app` name none, which means Docker Hub. */
const IMAGE_REGISTRY = /^([^/]*[.:][^/]*|localhost)\//;

const DOCKER_HUB_HOST = /(?:^|\.)docker\.(?:io|com)$/i;

const DOCKER_HUB_SENTENCE = /you have reached your (?:\w+ )?pull rate limit/i;

/**
 * True when Docker could not download an image because Docker Hub limits the downloads from this
 * network. Another registry's 429 is not Docker Hub's, so what the error says about the registry
 * decides: the address that refused, else the image the Hub asked for, else Docker Hub's own sentence.
 */
export function isDockerHubRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!TOO_MANY_REQUESTS.test(message)) {
    return false;
  }

  const refusedBy = message.match(REFUSED_REQUEST_HOST)?.[1];
  if (refusedBy) {
    return DOCKER_HUB_HOST.test(refusedBy);
  }

  const image = message.match(PULLED_IMAGE)?.[1];
  if (image) {
    return DOCKER_HUB_HOST.test(image.match(IMAGE_REGISTRY)?.[1] ?? 'docker.io');
  }

  return DOCKER_HUB_SENTENCE.test(message);
}
