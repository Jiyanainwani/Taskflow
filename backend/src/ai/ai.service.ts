import { createHash } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Inject } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { ZodError } from 'zod';
import {
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  TypeValidationError,
} from 'ai';

import { REDIS_CLIENT } from '../cache/redis.constants.js';
import { InvalidMagicOutputError, GeminiAiModel } from './gemini-ai-model.js';
import { MagicAddDto } from './dto/magic-add.dto.js';
import {
  MagicTasksSchema,
  type MagicTaskDraft,
} from './schemas/magic-task.schema.js';

const MAX_NOTES_LENGTH = 12_000;
const CACHE_TTL_SECONDS = 24 * 60 * 60;

const QUOTA_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIREAT', KEYS[1], ARGV[1])
end
if count > tonumber(ARGV[2]) then
  redis.call('DECR', KEYS[1])
  return -1
end
return count
`;

const REFUND_QUOTA_SCRIPT = `
local count = redis.call('GET', KEYS[1])
if not count then return 0 end
local remaining = redis.call('DECR', KEYS[1])
if remaining <= 0 then
  redis.call('DEL', KEYS[1])
  return 0
end
return remaining
`;

export type MagicAddResult = {
  tasks: MagicTaskDraft[];
  cached: boolean;
};

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    private readonly model: GeminiAiModel,
    private readonly configService: ConfigService,
    private readonly pinoLogger: PinoLogger,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async generateMagicTasks(userId: string, dto: MagicAddDto): Promise<MagicAddResult> {
    const notes = this.normalizeNotes(dto.notes);
    if (!this.model.isConfigured()) {
      throw new ServiceUnavailableException(
        'AI features are not configured. Please ask an administrator.',
      );
    }

    const cacheKey = this.cacheKey(userId, notes);
    const cached = await this.readCache(cacheKey);
    const quota = await this.consumeQuota(userId);

    if (cached) {
      await this.recordCacheHit(userId);
      this.pinoLogger.info(
        { userId, cacheHit: true, requestNumber: quota.used },
        'AI magic add served from cache',
      );
      return { tasks: cached, cached: true };
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptStartedAt = Date.now();
      try {
        const result = await this.model.generateMagicTasks(
          notes,
          attempt === 1,
        );
        const tasks = MagicTasksSchema.parse(result.tasks);
        const estimatedCostUsd = this.estimateCost(
          result.inputTokens,
          result.outputTokens,
        );

        await this.writeCache(cacheKey, tasks);
        await this.recordModelUsage(
          userId,
          result.inputTokens,
          result.outputTokens,
          estimatedCostUsd,
        );

        this.pinoLogger.info(
          {
            userId,
            model: this.configService.get<string>('AI_TEXT_MODEL') ?? 'gemini-3.5-flash-lite',
            attempt: attempt + 1,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            estimatedCostUsd,
          },
          'AI magic add completed',
        );

        return { tasks, cached: false };
      } catch (error) {
        if (
          (error instanceof InvalidMagicOutputError || error instanceof ZodError) &&
          attempt === 0
        ) {
          continue;
        }

        if (error instanceof InvalidMagicOutputError || error instanceof ZodError) {
          await this.refundQuota(userId, quota.date);
          throw new BadGatewayException(
            'I could not structure tasks from those notes. Try simplifying them and try again.',
          );
        }

        const providerError =
          error && typeof error === 'object'
            ? (error as { statusCode?: unknown; isRetryable?: unknown })
            : undefined;
        const statusCode =
          typeof providerError?.statusCode === 'number'
            ? providerError.statusCode
            : undefined;
        const retryable =
          typeof providerError?.isRetryable === 'boolean'
            ? providerError.isRetryable
            : undefined;
        const timedOut =
          error instanceof Error &&
          /timeout|timed out/i.test(`${error.name} ${error.message}`);

        this.logger.error('Gemini task generation failed');
        this.pinoLogger.error(
          {
            userId,
            model: this.configService.get<string>('AI_TEXT_MODEL') ?? 'gemini-3.5-flash-lite',
            attempt: attempt + 1,
            errorName: error instanceof Error ? error.name : 'UnknownError',
            statusCode,
            retryable,
            durationMs: Date.now() - attemptStartedAt,
          },
          'AI magic add provider request failed',
        );
        await this.refundQuota(userId, quota.date);
        throw new ServiceUnavailableException(
          timedOut
            ? 'Task suggestions took too long. Please try again with shorter notes.'
            : 'Task suggestions are temporarily unavailable. Please try again.',
        );
      }
    }

    throw new BadGatewayException(
      'I could not structure tasks from those notes. Try simplifying them and try again.',
    );
  }

  async streamMagicTasks(userId: string, dto: MagicAddDto, response: Response) {
    const notes = this.normalizeNotes(dto.notes);
    if (!this.model.isConfigured()) {
      throw new ServiceUnavailableException(
        'AI features are not configured. Please ask an administrator.',
      );
    }

    const cacheKey = this.cacheKey(userId, notes);
    const cached = await this.readCache(cacheKey);
    const quota = await this.consumeQuota(userId);
    let quotaRefunded = false;
    const refundQuota = async () => {
      if (quotaRefunded) return;
      quotaRefunded = true;
      await this.refundQuota(userId, quota.date);
    };

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    if (cached) {
      this.writeStreamEvent(response, { type: 'attempt', attempt: 1 });
      for (const task of cached) {
        this.writeStreamEvent(response, { type: 'task', task });
      }
      this.writeStreamEvent(response, { type: 'complete', cached: true });
      response.end();
      await this.recordCacheHit(userId);
      this.pinoLogger.info(
        { userId, cacheHit: true, requestNumber: quota.used },
        'AI magic add stream served from cache',
      );
      return;
    }

    const abortController = new AbortController();
    response.once('close', () => {
      if (!response.writableEnded) abortController.abort();
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (response.destroyed) {
        await refundQuota();
        return;
      }
      this.writeStreamEvent(response, { type: 'attempt', attempt: attempt + 1 });
      const attemptStartedAt = Date.now();
      try {
        const result = this.model.streamMagicTasks(
          notes,
          attempt === 1,
          abortController.signal,
        );
        let streamedTaskCount = 0;
        for await (const task of result.elementStream) {
          if (response.destroyed) {
            await refundQuota();
            return;
          }
          streamedTaskCount += 1;
          if (streamedTaskCount > 12) throw new InvalidMagicOutputError();
          this.writeStreamEvent(response, { type: 'task', task });
        }

        const tasks = MagicTasksSchema.parse(await result.output);
        const usage = await result.totalUsage;
        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const estimatedCostUsd = this.estimateCost(inputTokens, outputTokens);
        await this.writeCache(cacheKey, tasks);
        await this.recordModelUsage(
          userId,
          inputTokens,
          outputTokens,
          estimatedCostUsd,
        );
        this.pinoLogger.info(
          {
            userId,
            feature: 'magic-add',
            model: this.configService.get<string>('AI_TEXT_MODEL') ?? 'gemini-3.5-flash-lite',
            attempt: attempt + 1,
            inputTokens,
            outputTokens,
            estimatedCostUsd,
            durationMs: Date.now() - attemptStartedAt,
          },
          'AI magic add stream completed',
        );
        this.writeStreamEvent(response, { type: 'complete', cached: false });
        response.end();
        return;
      } catch (error) {
        if (abortController.signal.aborted || response.destroyed) {
          await refundQuota();
          return;
        }
        const invalidStructuredOutput =
          error instanceof InvalidMagicOutputError ||
          error instanceof ZodError ||
          NoObjectGeneratedError.isInstance(error) ||
          TypeValidationError.isInstance(error);

        if (NoOutputGeneratedError.isInstance(error) && attempt === 0) {
          this.writeStreamEvent(response, { type: 'attempt', attempt: 2 });
          try {
            const fallback = await this.model.generateMagicTasks(notes, true);
            const tasks = MagicTasksSchema.parse(fallback.tasks);
            for (const task of tasks) {
              if (response.destroyed) {
                await refundQuota();
                return;
              }
              this.writeStreamEvent(response, { type: 'task', task });
            }
            const estimatedCostUsd = this.estimateCost(
              fallback.inputTokens,
              fallback.outputTokens,
            );
            await this.writeCache(cacheKey, tasks);
            await this.recordModelUsage(
              userId,
              fallback.inputTokens,
              fallback.outputTokens,
              estimatedCostUsd,
            );
            this.pinoLogger.info(
              {
                userId,
                feature: 'magic-add',
                model: this.configService.get<string>('AI_TEXT_MODEL') ?? 'gemini-3.5-flash-lite',
                attempt: 2,
                mode: 'non-streaming-fallback',
                inputTokens: fallback.inputTokens,
                outputTokens: fallback.outputTokens,
                estimatedCostUsd,
                durationMs: Date.now() - attemptStartedAt,
              },
              'AI magic add fallback completed',
            );
            this.writeStreamEvent(response, { type: 'complete', cached: false });
            response.end();
            return;
          } catch (fallbackError) {
            if (response.destroyed) {
              await refundQuota();
              return;
            }
            await refundQuota();
            const invalidFallback =
              fallbackError instanceof InvalidMagicOutputError ||
              fallbackError instanceof ZodError ||
              NoObjectGeneratedError.isInstance(fallbackError) ||
              NoOutputGeneratedError.isInstance(fallbackError) ||
              TypeValidationError.isInstance(fallbackError);
            if (!invalidFallback) {
              const fallbackProviderError =
                fallbackError && typeof fallbackError === 'object'
                  ? (fallbackError as { statusCode?: unknown })
                  : undefined;
              this.pinoLogger.error(
                {
                  userId,
                  feature: 'magic-add',
                  model: this.configService.get<string>('AI_TEXT_MODEL') ?? 'gemini-3.5-flash-lite',
                  attempt: 2,
                  errorName: fallbackError instanceof Error ? fallbackError.name : 'UnknownError',
                  statusCode: typeof fallbackProviderError?.statusCode === 'number'
                    ? fallbackProviderError.statusCode
                    : undefined,
                  durationMs: Date.now() - attemptStartedAt,
                },
                'AI magic add fallback provider request failed',
              );
            }
            this.writeStreamEvent(response, {
              type: 'error',
              message: invalidFallback
                ? 'I could not structure tasks from those notes. Try simplifying them and try again.'
                : 'Task suggestions are temporarily unavailable. Please try again.',
            });
            response.end();
            return;
          }
        }

        if (invalidStructuredOutput && attempt === 0) continue;
        if (invalidStructuredOutput) {
          await refundQuota();
          this.writeStreamEvent(response, {
            type: 'error',
            message: 'I could not structure tasks from those notes. Try simplifying them and try again.',
          });
          response.end();
          return;
        }

        const providerError =
          error && typeof error === 'object'
            ? (error as { statusCode?: unknown; isRetryable?: unknown })
            : undefined;
        this.pinoLogger.error(
          {
            userId,
            feature: 'magic-add',
            model: this.configService.get<string>('AI_TEXT_MODEL') ?? 'gemini-3.5-flash-lite',
            attempt: attempt + 1,
            errorName: error instanceof Error ? error.name : 'UnknownError',
            statusCode:
              typeof providerError?.statusCode === 'number'
                ? providerError.statusCode
                : undefined,
            durationMs: Date.now() - attemptStartedAt,
          },
          'AI magic add stream provider request failed',
        );
        await refundQuota();
        this.writeStreamEvent(response, {
          type: 'error',
          message:
            error instanceof Error && /timeout|timed out/i.test(`${error.name} ${error.message}`)
              ? 'Task suggestions took too long. Please try again with shorter notes.'
              : 'Task suggestions are temporarily unavailable. Please try again.',
        });
        response.end();
        return;
      }
    }
  }

  async streamDailyDigest(
    userId: string,
    tasks: Array<Record<string, unknown>>,
    response: Response,
  ) {
    if (!this.model.isConfigured()) {
      throw new ServiceUnavailableException(
        'AI features are not configured. Please ask an administrator.',
      );
    }

    const snapshot = JSON.stringify(tasks);
    const cacheKey = `taskflow:ai:v1:digest:cache:${userId}:${createHash('sha256').update(snapshot).digest('hex')}`;
    let cachedText: string | null = null;
    try {
      cachedText = await this.redis.get(cacheKey);
    } catch {
      // The digest can still be generated if the optional cache is unavailable.
    }

    const quota = await this.consumeQuota(userId);
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    if (cachedText) {
      this.writeStreamEvent(response, { text: cachedText, cached: true });
      this.writeStreamEvent(response, { done: true });
      response.end();
      await this.recordCacheHit(userId);
      return;
    }

    const startedAt = Date.now();
    let fullText = '';
    const abortController = new AbortController();
    response.once('close', () => {
      if (!response.writableEnded) abortController.abort();
    });
    try {
      const result = this.model.streamDailyDigest(tasks, abortController.signal);
      for await (const chunk of result.textStream) {
        if (response.destroyed) {
          await this.refundQuota(userId, quota.date);
          return;
        }
        fullText += chunk;
        this.writeStreamEvent(response, { text: chunk, cached: false });
      }

      if (!fullText.trim()) {
        throw new Error('The model returned an empty digest');
      }

      const usage = await result.usage;
      const inputTokens = usage.inputTokens ?? 0;
      const outputTokens = usage.outputTokens ?? 0;
      const estimatedCostUsd = this.estimateCost(inputTokens, outputTokens);
      await this.writeCacheText(cacheKey, fullText);
      await this.recordModelUsage(
        userId,
        inputTokens,
        outputTokens,
        estimatedCostUsd,
      );
      this.pinoLogger.info(
        {
          userId,
          feature: 'daily-digest',
          inputTokens,
          outputTokens,
          estimatedCostUsd,
          durationMs: Date.now() - startedAt,
        },
        'AI daily digest completed',
      );
      this.writeStreamEvent(response, { done: true });
      response.end();
    } catch (error) {
      await this.refundQuota(userId, quota.date);
      this.logger.error('Gemini daily digest generation failed');
      this.pinoLogger.error(
        {
          userId,
          feature: 'daily-digest',
          errorName: error instanceof Error ? error.name : 'UnknownError',
          durationMs: Date.now() - startedAt,
        },
        'AI daily digest provider request failed',
      );
      if (!response.destroyed) {
        this.writeStreamEvent(response, {
          error: 'The daily digest is temporarily unavailable. Please try again.',
        });
        response.end();
      }
    }
  }

  streamTaskSummary(
    userId: string,
    task: Record<string, unknown>,
    response: Response,
  ) {
    return this.streamDailyDigest(userId, [task], response);
  }

  async getUsage(userId: string) {
    const date = this.utcDateKey();
    const quotaKey = this.quotaKey(userId, date);
    const usageKey = this.usageKey(userId, date);

    try {
      const [quotaUsed, usage] = await Promise.all([
        this.redis.get(quotaKey),
        this.redis.hgetall(usageKey),
      ]);
      const dailyLimit = this.dailyLimit();
      const modelCalls = Number(usage.modelCalls ?? 0);
      const estimatedCostUsd = Number(usage.estimatedCostUsd ?? 0);

      return {
        date,
        requestsUsed: Number(quotaUsed ?? 0),
        dailyLimit,
        remaining: Math.max(0, dailyLimit - Number(quotaUsed ?? 0)),
        modelCalls,
        cacheHits: Number(usage.cacheHits ?? 0),
        inputTokens: Number(usage.inputTokens ?? 0),
        outputTokens: Number(usage.outputTokens ?? 0),
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(8)),
        averageCostPerModelCallUsd:
          modelCalls === 0
            ? 0
            : Number((estimatedCostUsd / modelCalls).toFixed(8)),
      };
    } catch {
      throw new ServiceUnavailableException(
        'AI usage information is temporarily unavailable.',
      );
    }
  }

  private normalizeNotes(value: string) {
    const notes = value.replace(/\r\n?/g, '\n').trim();
    if (!notes) throw new BadRequestException('Paste meeting notes first.');
    if (notes.length > MAX_NOTES_LENGTH) {
      throw new BadRequestException(
        `Meeting notes must be ${MAX_NOTES_LENGTH.toLocaleString()} characters or fewer.`,
      );
    }
    if (!/[\p{L}\p{N}]/u.test(notes)) {
      throw new BadRequestException(
        'Add some words or numbers so I can find task suggestions.',
      );
    }
    return notes;
  }

  async consumeQuota(userId: string) {
    const now = new Date();
    const date = this.utcDateKey(now);
    const expiresAt = Math.floor(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) /
        1000,
    );

    try {
      const result = await this.redis.eval(
        QUOTA_SCRIPT,
        1,
        this.quotaKey(userId, date),
        String(expiresAt),
        String(this.dailyLimit()),
      );
      if (Number(result) < 0) {
        throw new HttpException(
          'You have reached today’s AI request limit. Try again tomorrow.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      return { used: Number(result), date };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(
        'AI requests are temporarily unavailable. Please try again.',
      );
    }
  }

  async refundQuota(userId: string, date: string) {
    try {
      await this.redis.eval(
        REFUND_QUOTA_SCRIPT,
        1,
        this.quotaKey(userId, date),
      );
    } catch {
      this.logger.warn('Unable to refund AI quota after a failed request');
    }
  }

  private async readCache(key: string): Promise<MagicTaskDraft[] | null> {
    try {
      const value = await this.redis.get(key);
      if (!value) return null;
      return MagicTasksSchema.parse(JSON.parse(value));
    } catch {
      throw new ServiceUnavailableException(
        'AI task suggestions are temporarily unavailable. Please try again.',
      );
    }
  }

  private async writeCache(key: string, tasks: MagicTaskDraft[]) {
    try {
      await this.redis.set(
        key,
        JSON.stringify(tasks),
        'EX',
        CACHE_TTL_SECONDS,
      );
    } catch {
      // A cache write should not discard valid model output.
    }
  }

  private async writeCacheText(key: string, text: string) {
    try {
      await this.redis.set(key, text, 'EX', CACHE_TTL_SECONDS);
    } catch {
      // A cache write should not discard valid model output.
    }
  }

  private writeStreamEvent(response: Response, payload: Record<string, unknown>) {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  private async recordCacheHit(userId: string) {
    try {
      const key = this.usageKey(userId, this.utcDateKey());
      await this.redis.hincrby(key, 'cacheHits', 1);
      await this.redis.expire(key, CACHE_TTL_SECONDS);
    } catch {
      // Usage telemetry must not block a cached response.
    }
  }

  private async recordModelUsage(
    userId: string,
    inputTokens: number,
    outputTokens: number,
    estimatedCostUsd: number,
  ) {
    try {
      const key = this.usageKey(userId, this.utcDateKey());
      await this.redis
        .multi()
        .hincrby(key, 'modelCalls', 1)
        .hincrby(key, 'inputTokens', inputTokens)
        .hincrby(key, 'outputTokens', outputTokens)
        .hincrbyfloat(key, 'estimatedCostUsd', estimatedCostUsd)
        .expire(key, CACHE_TTL_SECONDS)
        .exec();
    } catch {
      this.logger.warn('Unable to record AI usage metrics');
    }
  }

  async recordEmbeddingUsage(userId: string, inputTokens: number) {
    try {
      const key = this.usageKey(userId, this.utcDateKey());
      const rate = this.configService.get<number>('AI_EMBEDDING_USD_PER_MILLION') ?? 0.15;
      const cost = (inputTokens * rate) / 1_000_000;
      await this.redis
        .multi()
        .hincrby(key, 'modelCalls', 1)
        .hincrby(key, 'inputTokens', inputTokens)
        .hincrbyfloat(key, 'estimatedCostUsd', cost)
        .expire(key, CACHE_TTL_SECONDS)
        .exec();
      return cost;
    } catch {
      this.logger.warn('Unable to record embedding usage metrics');
      return 0;
    }
  }

  async recordTextGenerationUsage(
    userId: string,
    inputTokens: number,
    outputTokens: number,
  ) {
    const estimatedCostUsd = this.estimateCost(inputTokens, outputTokens);
    await this.recordModelUsage(
      userId,
      inputTokens,
      outputTokens,
      estimatedCostUsd,
    );
    return estimatedCostUsd;
  }

  async recordFeatureCacheHit(userId: string) {
    await this.recordCacheHit(userId);
  }

  private cacheKey(userId: string, notes: string) {
    const hash = createHash('sha256').update(notes).digest('hex');
    return `taskflow:ai:v1:magic-add:cache:${userId}:${hash}`;
  }

  private quotaKey(userId: string, date: string) {
    return `taskflow:ai:v1:quota:${userId}:${date}`;
  }

  private usageKey(userId: string, date: string) {
    return `taskflow:ai:v1:usage:${userId}:${date}`;
  }

  private dailyLimit() {
    return this.configService.get<number>('AI_DAILY_REQUEST_LIMIT') ?? 10;
  }

  private estimateCost(inputTokens: number, outputTokens: number) {
    const inputRate =
      this.configService.get<number>('AI_INPUT_USD_PER_MILLION') ?? 0.3;
    const outputRate =
      this.configService.get<number>('AI_OUTPUT_USD_PER_MILLION') ?? 2.5;
    return (
      (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000
    );
  }

  private utcDateKey(date = new Date()) {
    return date.toISOString().slice(0, 10);
  }
}
