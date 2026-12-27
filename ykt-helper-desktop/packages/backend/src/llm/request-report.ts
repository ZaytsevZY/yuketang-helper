import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AiRequestReport,
  AnswerProposal,
  TokenUsage,
} from '@ykt/contracts';

// Each proposal owns a set of counters. No messages, URLs or credentials are
// retained here. Shared OCR work runs in its creator's context (see pump).
export const requestMetrics = new AsyncLocalStorage<
  RequestMetrics | undefined
>();

export async function withRequestReport(
  generate: () => Promise<AnswerProposal>,
): Promise<AnswerProposal> {
  const metrics = new RequestMetrics();
  const proposal = await requestMetrics.run(metrics, generate);
  // The service already saved the original proposal. Only the caller gets this copy.
  return { ...proposal, requestReport: metrics.finish() };
}

export class RequestMetrics {
  private readonly started = performance.now();
  private messages = 0;
  private images = 0;
  private modelUsage: TokenUsage | null = null;
  private readonly ocrTotals: (number | null)[] = [];
  ocrWaitTimedOut = false;
  ocrReuse: AiRequestReport['ocrReuse'] = null;

  reasoning(messages: readonly unknown[]) {
    this.messages = messages.length;
    for (const message of messages) {
      const content = (message as { content?: unknown } | null)?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === 'image_url') this.images++;
        }
      }
    }
    return {
      onUsage: ({ input, output, total }: TokenUsage) => {
        this.modelUsage = { input, output, total };
      },
    };
  }

  ocr() {
    // Record the attempt before awaiting the provider, even on failure.
    const index = this.ocrTotals.push(null) - 1;
    return {
      onUsage: ({ total }: TokenUsage) => {
        this.ocrTotals[index] = total;
      },
    };
  }

  finish(): AiRequestReport {
    const ocrTokens = this.ocrTotals.reduce<number | null>(
      (sum, n) => (sum === null || n === null ? null : sum + n),
      0,
    );
    return {
      elapsedMs: Math.round(performance.now() - this.started),
      messages: this.messages,
      images: this.images,
      modelUsage: this.modelUsage,
      ocrCalls: this.ocrTotals.length,
      ocrTokens:
        !this.ocrWaitTimedOut && Number.isSafeInteger(ocrTokens)
          ? ocrTokens
          : null,
      ...(this.ocrWaitTimedOut ? { ocrWaitTimedOut: true } : {}),
      ocrReuse: this.ocrReuse,
    };
  }
}
