import { ServiceUnavailableException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceRagService } from './workspace-rag.service.js';

describe('WorkspaceRagService', () => {
  let searchService: { retrieveForAnswer: ReturnType<typeof vi.fn> };
  let aiService: {
    consumeQuota: ReturnType<typeof vi.fn>;
    refundQuota: ReturnType<typeof vi.fn>;
    recordTextGenerationUsage: ReturnType<typeof vi.fn>;
  };
  let model: { isConfigured: ReturnType<typeof vi.fn>; answerWorkspace: ReturnType<typeof vi.fn> };
  let service: WorkspaceRagService;

  beforeEach(() => {
    searchService = { retrieveForAnswer: vi.fn() };
    aiService = {
      consumeQuota: vi.fn().mockResolvedValue({ used: 1, date: '2026-12-03' }),
      refundQuota: vi.fn().mockResolvedValue(undefined),
      recordTextGenerationUsage: vi.fn().mockResolvedValue(0.001),
    };
    model = {
      isConfigured: vi.fn().mockReturnValue(true),
      answerWorkspace: vi.fn(),
    };
    service = new WorkspaceRagService(
      searchService as never,
      aiService as never,
      model as never,
      { info: vi.fn(), error: vi.fn() } as never,
    );
  });

  it('does not consume a daily AI request when workspace retrieval fails', async () => {
    searchService.retrieveForAnswer.mockRejectedValue(new Error('cached task date failed'));

    await expect(service.ask('user-1', { question: 'What is in progress?' }))
      .rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(aiService.consumeQuota).not.toHaveBeenCalled();
    expect(aiService.refundQuota).not.toHaveBeenCalled();
    expect(model.answerWorkspace).not.toHaveBeenCalled();
  });

  it('refunds the reserved request when answer generation fails', async () => {
    searchService.retrieveForAnswer.mockResolvedValue([{
      citationId: 'S1',
      sourceType: 'task',
      sourceId: 'task-1',
      taskId: 'task-1',
      title: 'Prepare release',
      excerpt: 'Prepare the release notes.',
      score: 0.9,
    }]);
    model.answerWorkspace.mockRejectedValue(new Error('provider unavailable'));

    await expect(service.ask('user-1', { question: 'What needs doing?' }))
      .rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(aiService.consumeQuota).toHaveBeenCalledOnce();
    expect(aiService.refundQuota).toHaveBeenCalledWith('user-1', '2026-12-03');
  });
});
