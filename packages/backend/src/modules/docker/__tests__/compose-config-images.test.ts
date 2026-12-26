import { describe, expect, it } from 'vitest';
import { isForPlatform, parseComposeConfigImages } from '../compose-config-images';

describe('parseComposeConfigImages', () => {
  it('names the image of every service, and the platform of one that asks for it', () => {
    const config = `
name: nitter
services:
  redis:
    image: redis:alpine
  web:
    environment:
      IMAGE: 'image: not-this'
    image: zedeus/nitter:latest@sha256:0f0f
    platform: linux/amd64
`;

    expect(parseComposeConfigImages(config)).toEqual([
      { service: 'redis', image: 'redis:alpine' },
      { service: 'web', image: 'zedeus/nitter:latest@sha256:0f0f', platform: 'linux/amd64' },
    ]);
  });

  // Read as "no image is missing", an answer without services would let a restart take the app down.
  it.each(['', 'name: nitter'])('refuses output that lists no services: %j', (output) => {
    expect(() => parseComposeConfigImages(output)).toThrow('lists no services');
  });
});

describe('isForPlatform', () => {
  it.each([
    ['amd64', 'linux/amd64', true],
    ['amd64', 'linux/x86_64', true],
    ['arm64', 'linux/arm64/v8', true],
    ['arm64', 'linux/aarch64', true],
    ['arm64', 'linux/amd64', false],
    ['amd64', 'linux/arm64', false],
  ])('an image for %s on %s: %s', (architecture, platform, expected) => {
    expect(isForPlatform(architecture, platform)).toBe(expected);
  });
});
