import { describe, expect, it } from 'vitest';
import { isModelUnloadRequest } from '../model-unload-request';

describe('isModelUnloadRequest', () => {
  it.each([
    ['/api/generate', { keep_alive: 0 }],
    ['/api/generate', { prompt: '', keep_alive: '0' }],
    ['/api/generate', { prompt: null, keep_alive: '0s' }],
    ['/api/generate', { prompt: '', keep_alive: '1ms' }],
    ['/api/chat', { messages: [], keep_alive: 0 }],
    ['/api/chat', { keep_alive: '0h0m0s' }],
    ['/api/chat', { prompt: 'not what this route reads', keep_alive: 0 }],
    ['/api/embed', { input: '', keep_alive: 0 }],
    ['/api/embed', { input: [''], keep_alive: 0 }],
    ['/api/embeddings', { prompt: '', keep_alive: 0 }],
  ])('is true for %s with %j', (path, body) => {
    expect(isModelUnloadRequest(path, { model: 'm', ...body })).toBe(true);
  });

  it.each([
    // Loading a model for use, and keeping it.
    ['/api/generate', {}],
    ['/api/generate', { keep_alive: '5m', options: { num_ctx: 8192 } }],
    ['/api/generate', { prompt: '', keep_alive: '1h30m' }],
    ['/api/chat', { messages: [], keep_alive: -1 }],
    ['/api/chat', { messages: [], keep_alive: '-1m' }],
    // Work, whatever happens to the model afterwards.
    ['/api/generate', { prompt: 'hello', keep_alive: 0 }],
    ['/api/chat', { messages: [{ role: 'user', content: 'hello' }], keep_alive: 0 }],
    ['/api/embed', { input: ['hello'], keep_alive: 0 }],
    // Ollama reads no keep_alive here, and this is no duration.
    ['/v1/chat/completions', { messages: [], keep_alive: 0 }],
    ['/api/generate', { keep_alive: 'soon' }],
  ])('is false for %s with %j', (path, body) => {
    expect(isModelUnloadRequest(path, { model: 'm', ...body })).toBe(false);
  });

  it('is false for a body that is no object', () => {
    expect(isModelUnloadRequest('/api/generate', undefined)).toBe(false);
    expect(isModelUnloadRequest('/api/generate', 'keep_alive')).toBe(false);
  });
});
