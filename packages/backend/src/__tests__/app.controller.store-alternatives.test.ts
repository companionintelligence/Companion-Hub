import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { AppController } from '../app.controller';

describe('GET /api/store/alternatives', () => {
  it("answers with the processors of each store app, which Portal's own answer leaves out", async () => {
    const answer = { ai: [{ alternatives: [{ name: 'ComfyUI', appSlug: 'comfyui', supported_architectures: ['amd64'] }] }] };
    const module = await Test.createTestingModule({
      controllers: [AppController],
      providers: [{ provide: MarketplaceService, useValue: { getStoreAlternatives: async () => answer } }],
    })
      .useMocker(mock)
      .compile();

    await expect(module.get(AppController).getStoreAlternatives()).resolves.toBe(answer);
  });
});
