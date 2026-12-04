import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { ConfigurationService } from '@/core/config/configuration.service';
import { KeptChatModelsService } from '../kept-chat-models.service';

describe('KeptChatModelsService', () => {
  const withPreferred = (preferredModel: string | null) => {
    const configuration = mock<ConfigurationService>();
    configuration.getInferencePreferences.mockImplementation(() => ({ preferredModel }) as never);
    return { configuration, kept: new KeptChatModelsService(configuration) };
  };

  it('answers per app while the failed model, or none, is the saved chat model', () => {
    const { configuration, kept } = withPreferred('gemma4-12b');
    kept.keep('ci-memory', 'gemma3:270m', 'gemma4-12b');

    expect(kept.keptFor('ci-memory')).toEqual({ engineId: 'gemma3:270m', choice: 'gemma4-12b' });
    expect(kept.keptFor('openclaw')).toBeNull();

    configuration.getInferencePreferences.mockReturnValue({ preferredModel: null } as never);
    expect(kept.keptFor('ci-memory')?.engineId).toBe('gemma3:270m');
  });

  it('forgets every app once another chat model is saved, and does not come back', () => {
    const { configuration, kept } = withPreferred('gemma4-12b');
    kept.keep('ci-memory', 'gemma3:270m', 'gemma4-12b');

    configuration.getInferencePreferences.mockReturnValue({ preferredModel: 'qwen3-1-7b' } as never);
    expect(kept.keptFor('ci-memory')).toBeNull();
    configuration.getInferencePreferences.mockReturnValue({ preferredModel: 'gemma4-12b' } as never);
    expect(kept.keptFor('ci-memory')).toBeNull();
  });

  it('starts over when another chosen model fails', () => {
    const { configuration, kept } = withPreferred('gemma4-12b');
    kept.keep('ci-memory', 'gemma3:270m', 'gemma4-12b');
    kept.keep('openclaw', 'qwen3:8b', 'gemma4-12b');

    configuration.getInferencePreferences.mockReturnValue({ preferredModel: 'qwen3-1-7b' } as never);
    kept.keep('ci-memory', 'gemma3:4b', 'qwen3-1-7b');

    expect(kept.keptFor('ci-memory')).toEqual({ engineId: 'gemma3:4b', choice: 'qwen3-1-7b' });
    expect(kept.keptFor('openclaw')).toBeNull();
  });
});
