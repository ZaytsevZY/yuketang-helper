import { createHash } from 'node:crypto';
import type { AppDataStore } from '@ykt/storage';
import { preparedImageDigest } from './ocr-image-key.js';
import type { OcrRecipe } from './problem-ocr-service.js';

interface CacheTask {
  key: string;
  recipe: OcrRecipe;
  promise: Promise<string | null>;
  expiresAt?: number;
  fromStorage?: boolean;
  imageDigest?: string;
}

export function usableOcr(text: string) {
  return /[\p{L}\p{N}]/u.test(
    text.replace(/无法辨认|无法识别|未识别到文字/gu, ''),
  );
}

// URL hits avoid downloads. On a URL miss compare the bytes already prepared
// for OCR, without persisting either the image or its signed URL.
export class OcrContentCache {
  readonly #pending = new Map<string, CacheTask>();
  constructor(private readonly storage: AppDataStore) {}

  async lookup(image: string, task: CacheTask) {
    delete task.imageDigest;
    const digest = preparedImageDigest(image);
    if (!digest) return;
    task.imageDigest = digest;
    const { identity, profileId, model } = task.recipe;
    const key =
      'problem-ocr:content:v1:' +
      createHash('sha256')
        .update(JSON.stringify([digest, identity, profileId, model]))
        .digest('hex');
    const active = this.#pending.get(key);
    if (active) {
      // A failed request is not permission for its followers to retry.
      const text = await active.promise;
      if (!text || !active.expiresAt || active.expiresAt <= Date.now())
        throw new Error('共享的 OCR 任务未完成或已过期。');
      task.fromStorage = true;
      return { text, expiresAt: active.expiresAt };
    }

    // Reserve before the first async read. All exit paths settle task.promise.
    this.#pending.set(key, task);
    void task.promise.then(() => this.#pending.delete(key));
    const cached = await this.storage.getDocument(key);
    const expiresAt = cached?.expiresAt ? Date.parse(cached.expiresAt) : 0;
    const value = cached?.value as Partial<OcrRecipe> & { text?: unknown };
    if (
      expiresAt > Date.now() &&
      value?.profileId === profileId &&
      value.model === model &&
      typeof value.text === 'string' &&
      usableOcr(value.text)
    ) {
      task.fromStorage = true;
      return { text: value.text.trim(), expiresAt };
    }
    return { key };
  }

  async save(
    task: CacheTask,
    text: string,
    expiresAt: number,
    contentKey?: string,
  ) {
    const { profileId, model } = task.recipe;
    const record = {
      kind: 'courseware' as const,
      value: {
        text,
        profileId,
        model,
        ...(task.imageDigest ? { imageDigest: task.imageDigest } : {}),
      },
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
    };
    if (contentKey)
      await this.storage.putDocument({ ...record, key: contentKey });
    await this.storage.putDocument({ ...record, key: task.key });
  }
}
