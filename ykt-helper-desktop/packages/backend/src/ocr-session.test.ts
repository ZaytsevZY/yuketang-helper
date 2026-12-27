import { ProblemType } from '@ykt/contracts';
import { describe, expect, it, vi } from 'vitest';
import { BackendRuntime } from './runtime.js';
import { InMemoryLessonRepository } from './repositories/lesson-repository.js';

const originalImage = 'data:image/png;base64,b2xk';
const updatedImage = 'data:image/png;base64,bmV3';
const answer =
  '{"answer":"B","explanation":"answer explanation","confidence":1,"failureReason":null}';
interface RequestBody {
  model: string;
  messages: unknown[];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function setup(
  complete: (
    body: RequestBody,
    signal: AbortSignal | null | undefined,
  ) => Promise<string>,
  prepareOcrImage?: () => Promise<string>,
) {
  const lessons = new InMemoryLessonRepository();
  const lesson = lessons.upsertLesson({
    id: 'lesson',
    title: 'Test',
    status: 'active',
  });
  lesson.upsertPresentation({
    id: 'deck',
    lessonId: 'lesson',
    title: 'Test',
    width: 1280,
    height: 720,
    slides: [
      {
        id: 'slide',
        index: 0,
        title: '',
        imageUrl: prepareOcrImage ? 'https://example.com/slide.png' : null,
        problem: {
          id: 'problem',
          lessonId: 'lesson',
          presentationId: 'deck',
          slideId: 'slide',
          type: ProblemType.SingleChoice,
          prompt: '题目内容',
          options: ['A', 'B'],
          blanks: [],
          result: null,
        },
      },
    ],
  });
  const requests: RequestBody[] = [];
  const runtime = new BackendRuntime({
    lessons,
    ...(prepareOcrImage ? { prepareOcrImage } : {}),
    fetcher: vi.fn(async (url, init) => {
      if (String(url).endsWith('/models'))
        return Response.json({
          data: [
            { id: 'text' },
            { id: 'gpt-test' },
            { id: 'vision', input_modalities: ['text', 'image'] },
            { id: 'ocr', input_modalities: ['text', 'image'] },
          ],
        });
      const body = JSON.parse(String(init?.body)) as RequestBody;
      requests.push(body);
      return Response.json({
        choices: [{ message: { content: await complete(body, init?.signal) } }],
      });
    }),
  });
  await runtime.start();
  const [profile] = await runtime.facade.connectAiProfile({
    baseUrl: 'https://example.com/v1',
    apiKey: 'fixture',
  });
  await runtime.facade.updateAiProfileSelection({
    id: profile!.id,
    model: 'text',
    visionModel: 'vision',
    ocrModel: 'ocr',
    translationModel: 'text',
    temperature: null,
  });
  return {
    runtime,
    requests,
    generate: (input: {
      retry?: boolean;
      imageUrls?: string[];
      customPrompt?: string;
    }) =>
      runtime.facade.generateAnswerProposal({
        problemId: 'problem',
        sessionId: 'chat',
        ...input,
      }),
  };
}

describe('AI session profile changes', () => {
  const other = { baseUrl: 'https://example.test/v1', apiKey: 'fixture-b' };

  it.each(['settings', 'capture', 'credential'])(
    'rejects a reused ID when the endpoint changes during %s',
    async (pause) => {
      const { runtime, requests, generate } = await setup(async ({ model }) =>
        model === 'ocr' ? 'OCR' : answer,
      );
      const started = deferred<void>();
      const resume = deferred<void>();
      const f = runtime.facade;
      const [profile] = (await f.getSettings()).aiProfiles;
      const wait = async () => {
        started.resolve();
        await resume.promise;
      };
      const spy = vi.spyOn(runtime.secretStore, 'get');
      try {
        if (pause === 'credential')
          spy.mockImplementationOnce(async () => {
            await wait();
            return other.apiKey;
          });
        const pending = f.generateAnswerProposal({
          problemId: 'problem',
          sessionId: 'chat',
          ...(pause === 'capture'
            ? {
                prepareImages: async () => {
                  await wait();
                  return [originalImage];
                },
              }
            : { imageUrls: [originalImage] }),
        });
        if (pause !== 'settings') await started.promise;
        await runtime.dataStore.updateSettings({
          aiProfiles: [{ ...profile!, baseUrl: other.baseUrl }],
        });
        resume.resolve();
        expect((await pending).status).toBe('failed');
        expect(requests).toEqual([]);
        if (pause !== 'credential') {
          expect((await generate({ imageUrls: [updatedImage] })).status).toBe(
            'ready',
          );
          expect(JSON.stringify(requests)).not.toContain(originalImage);
        }
      } finally {
        resume.resolve();
        spy.mockRestore();
        await runtime.stop();
      }
    },
  );

  it('preserves capture errors and prevents a slow capture replacing a newer retry', async () => {
    const { runtime, requests, generate } = await setup(async ({ model }) =>
      model === 'ocr' ? 'OCR' : answer,
    );
    const started = deferred<void>();
    const release = deferred<string[]>();
    const input = { problemId: 'problem', sessionId: 'chat' };
    try {
      const error = new Error('capture failed');
      await expect(
        runtime.facade.generateAnswerProposal({
          ...input,
          prepareImages: async () => {
            throw error;
          },
        }),
      ).rejects.toBe(error);
      const pending = runtime.facade.generateAnswerProposal({
        ...input,
        prepareImages: () => {
          started.resolve();
          return release.promise;
        },
      });
      await started.promise;
      expect(
        (await generate({ retry: true, imageUrls: [updatedImage] })).status,
      ).toBe('ready');
      release.resolve([originalImage]);
      expect((await pending).status).toBe('failed');
      expect(JSON.stringify(requests)).not.toContain(originalImage);
    } finally {
      release.resolve([]);
      await runtime.stop();
    }
  });

  it.each([false, true])(
    'rejects follow-ups and retries before sending history (reused profile ID: %s)',
    async (reuseId) => {
      const { runtime, requests, generate } = await setup(
        async ({ model, messages }) => {
          if (model !== 'ocr') return answer;
          return JSON.stringify(messages).includes(originalImage)
            ? 'PRIVATE OCR'
            : 'NEW OCR';
        },
      );
      const f = runtime.facade;
      try {
        const first = await generate({
          customPrompt: 'PRIVATE PROMPT',
          imageUrls: [originalImage],
        });
        expect(first.status).toBe('ready');
        if (reuseId) await f.deleteAiProfile(first.profileId);
        const profiles = await f.connectAiProfile(other);
        const replacement = profiles.find((p) => p.baseUrl === other.baseUrl)!;
        expect(replacement.id === first.profileId).toBe(reuseId);
        await f.updateAiProfileSelection({
          id: replacement.id,
          model: 'text',
          visionModel: 'vision',
          ocrModel: 'ocr',
          translationModel: 'text',
          temperature: null,
        });
        const before = requests.length;
        for (const retry of [false, true]) {
          const rejected = await generate({
            customPrompt: 'blocked follow-up',
            imageUrls: [updatedImage],
            retry,
          });
          expect(rejected.status).toBe('failed');
          expect(rejected.failureReason).toContain('请新建对话');
          expect(requests).toHaveLength(before);
        }
        const fresh = await f.generateAnswerProposal({
          problemId: 'problem',
          imageUrls: [updatedImage],
          customPrompt: 'new prompt',
        });
        expect(fresh.status).toBe('ready');
        expect(fresh.profileId).toBe(replacement.id);
        const sent = JSON.stringify(requests.slice(before));
        expect(sent).toContain('new prompt');
        expect(sent).not.toContain(originalImage);
        expect(sent).not.toMatch(
          /PRIVATE|blocked follow-up|answer explanation/,
        );
        if (!reuseId) {
          await f.selectAiProfile(first.profileId);
          expect((await generate({ customPrompt: 'resume' })).status).toBe(
            'ready',
          );
          const resumed = JSON.stringify(requests.at(-1)?.messages);
          expect(resumed).toContain('PRIVATE PROMPT');
          expect(resumed).toContain('answer explanation');
          expect(resumed).not.toContain('blocked follow-up');
        }
      } finally {
        await runtime.stop();
      }
    },
  );

  it.each(['ocr', 'vision'])(
    'discards a late %s result after switching services',
    async (pause) => {
      const started = deferred<void>();
      const release = deferred<void>();
      const { runtime, requests, generate } = await setup(async ({ model }) => {
        if (model === pause) {
          started.resolve();
          await release.promise;
        }
        return model === 'ocr' ? 'LATE TRANSCRIPT' : answer;
      });
      try {
        const pending = generate({ imageUrls: [originalImage] });
        await started.promise;
        await runtime.facade.connectAiProfile(other);
        release.resolve();
        expect(await pending).toMatchObject({
          status: 'failed',
          rawText: '',
          answer: null,
        });
        expect(requests.map((r) => r.model)).toEqual(
          pause === 'ocr' ? ['ocr'] : ['ocr', 'vision'],
        );
        if (pause === 'ocr') {
          const [first] = await runtime.facade.listAiProfiles();
          await runtime.facade.selectAiProfile(first!.id);
          expect((await generate({ customPrompt: 'resume' })).status).toBe(
            'ready',
          );
          expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain(
            'LATE TRANSCRIPT',
          );
        }
      } finally {
        release.resolve();
        await runtime.stop();
      }
    },
  );

  it('keeps an active reply when a competing request cannot start a turn', async () => {
    const started = deferred<void>();
    const release = deferred<void>();
    const { runtime, requests } = await setup(async () => {
      started.resolve();
      await release.promise;
      return 'First reply';
    });
    const input = {
      sessionId: 'shared',
      contextId: 'first',
      customPrompt: 'First',
    };
    try {
      const ask = (
        overrides: Partial<
          Parameters<typeof runtime.facade.generateAnswerProposal>[0]
        >,
      ) => runtime.facade.generateAnswerProposal({ ...input, ...overrides });
      const first = ask({});
      await started.promise;
      expect((await ask({ contextId: 'second' })).status).toBe('failed');
      await expect(
        ask({
          prepareImages: async () => {
            throw new Error('capture failed');
          },
        }),
      ).rejects.toThrow('capture failed');
      release.resolve();
      expect((await first).status).toBe('ready');
      expect(requests).toHaveLength(1);
    } finally {
      release.resolve();
      await runtime.stop();
    }
  });

  it('keeps a newer retry when an earlier profile lookup finishes last', async () => {
    const { runtime, requests, generate } = await setup(async ({ model }) =>
      model === 'ocr' ? 'OCR' : answer,
    );
    const release = deferred<void>();
    const settings = await runtime.dataStore.getSettings();
    const spy = vi
      .spyOn(runtime.dataStore, 'getSettings')
      .mockImplementationOnce(async () => {
        await release.promise;
        return settings;
      });
    try {
      const stale = generate({ imageUrls: [originalImage] });
      const retry = await generate({ retry: true, imageUrls: [updatedImage] });
      expect(retry.status).toBe('ready');
      release.resolve();
      expect((await stale).status).toBe('failed');
      expect(JSON.stringify(requests)).not.toContain(originalImage);
      expect((await generate({ customPrompt: 'follow up' })).status).toBe(
        'ready',
      );
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain(updatedImage);
    } finally {
      release.resolve();
      spy.mockRestore();
      await runtime.stop();
    }
  });
});

describe('OCR session lifecycle', () => {
  it.each(['{"answer":null,"failureReason":"not solved"}', '{"answer":"Z"}'])(
    'preserves the previous reply after an invalid regeneration: %s',
    async (invalid) => {
      let calls = 0;
      const { runtime, generate, requests } = await setup(async () =>
        ++calls === 2 ? invalid : answer,
      );
      try {
        expect((await generate({})).status).toBe('ready');
        expect((await generate({ retry: true })).status).toBe('failed');
        expect((await generate({ customPrompt: 'Explain' })).status).toBe(
          'ready',
        );
        expect(requests.at(-1)?.messages).toContainEqual({
          role: 'assistant',
          content: answer,
        });
      } finally {
        await runtime.stop();
      }
    },
  );

  it('retains explicit OCR even after failed follow-ups push the reply out of history', async () => {
    let replies = 0;
    const { runtime, generate, requests } = await setup(async ({ model }) => {
      if (model === 'ocr') return 'Explicit image';
      if (++replies > 1 && replies < 26) throw new Error('offline');
      return answer;
    });
    try {
      const [profile] = await runtime.facade.listAiProfiles();
      await runtime.facade.updateAiProfileSelection({
        id: profile!.id,
        model: 'text',
        visionModel: 'text',
        ocrModel: 'ocr',
        translationModel: 'text',
        temperature: null,
      });
      const other = vi
        .spyOn(runtime.problemOcr, 'text')
        .mockResolvedValue('Different slide');
      expect((await generate({ imageUrls: [originalImage] })).status).toBe(
        'ready',
      );
      for (let i = 1; i <= 24; i++)
        expect((await generate({ customPrompt: 'Follow ' + i })).status).toBe(
          'failed',
        );
      expect((await generate({ customPrompt: 'Continue' })).status).toBe(
        'ready',
      );
      expect(other).not.toHaveBeenCalled();
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
        'Explicit image',
      );
      expect(requests.filter((r) => r.model === 'ocr')).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
  });

  it('removes stale OCR when retry recognition fails and falls back to the new image', async () => {
    let ocrCalls = 0;
    const fixture = await setup(async ({ model }) => {
      if (model !== 'ocr') return answer;
      if (++ocrCalls === 1) return 'OLD OCR';
      throw new Error('OCR unavailable');
    });
    try {
      await fixture.generate({ imageUrls: [originalImage] });
      const result = await fixture.generate({
        retry: true,
        imageUrls: [updatedImage],
      });
      expect(result.status).toBe('ready');
      expect(result.warnings?.[0]).toContain('OCR unavailable');
      const messages = JSON.stringify(fixture.requests.at(-1)?.messages);
      expect(messages).toContain(updatedImage);
      expect(messages).not.toContain(originalImage);
      expect(messages).not.toContain('OLD OCR');
    } finally {
      await fixture.runtime.stop();
    }
  });

  it('replaces initial OCR on retry while preserving the original question and follow-up history', async () => {
    let ocrCalls = 0;
    const fixture = await setup(async ({ model }) =>
      model === 'ocr' ? (++ocrCalls === 1 ? 'OLD OCR' : 'NEW OCR') : answer,
    );
    try {
      await fixture.generate({
        imageUrls: [originalImage],
        customPrompt: 'Original request',
      });
      await fixture.generate({ customPrompt: 'Follow-up request' });
      const result = await fixture.generate({
        retry: true,
        imageUrls: [updatedImage],
        customPrompt: 'Follow-up request',
      });
      expect(result.status).toBe('ready');
      const messages = JSON.stringify(fixture.requests.at(-1)?.messages);
      expect(messages).toContain('NEW OCR');
      expect(messages).not.toContain('OLD OCR');
      expect(messages).toContain(updatedImage);
      expect(messages).not.toContain(originalImage);
      expect(messages).toContain('Original request');
      expect(messages.match(/Follow-up request/g)).toHaveLength(1);
      expect(messages.match(/answer explanation/g)).toHaveLength(1);
      const retryMessages = fixture.requests.at(-1)?.messages;
      await fixture.generate({ retry: true });
      expect(ocrCalls).toBe(2);
      expect(fixture.requests.at(-1)?.messages).toEqual(retryMessages);
      expect(fixture.requests.at(-1)?.model).toBe('vision');
    } finally {
      await fixture.runtime.stop();
    }
  });

  it.each(['resolve', 'reject'] as const)(
    'aborts old OCR before retry and ignores its late %s',
    async (outcome) => {
      const started = deferred<AbortSignal | null | undefined>();
      const release = deferred<string>();
      let ocrCalls = 0;
      const fixture = await setup(async ({ model }, signal) => {
        if (model !== 'ocr') return answer;
        if (++ocrCalls > 1) return 'CURRENT OCR';
        started.resolve(signal);
        const text = await release.promise;
        if (outcome === 'reject') throw new Error('late OCR error');
        return text;
      });
      try {
        const oldRequest = fixture.generate({ imageUrls: [originalImage] });
        const signal = await started.promise;
        const current = await fixture.generate({
          retry: true,
          imageUrls: [updatedImage],
        });
        release.resolve('STALE OCR');
        const stale = await oldRequest;
        expect(current.status).toBe('ready');
        expect(signal?.aborted).toBe(true);
        expect(stale.status).toBe('failed');
        expect(stale.warnings).toEqual([]);
        expect(
          fixture.requests.filter((request) => request.model === 'vision'),
        ).toHaveLength(1);
        await fixture.generate({ customPrompt: 'Explain' });
        const messages = JSON.stringify(fixture.requests.at(-1)?.messages);
        expect(messages).toContain('CURRENT OCR');
        expect(messages).not.toContain('STALE OCR');
      } finally {
        release.resolve('');
        await fixture.runtime.stop();
      }
    },
  );

  it('does not return a ready proposal for a superseded answer completion', async () => {
    const started = deferred<void>();
    const release = deferred<string>();
    let answerCalls = 0;
    const fixture = await setup(async ({ model }) => {
      if (model === 'ocr') return 'OCR';
      if (++answerCalls === 1) {
        started.resolve();
        return release.promise;
      }
      return answer;
    });
    try {
      const oldRequest = fixture.generate({ imageUrls: [originalImage] });
      await started.promise;
      expect(
        (await fixture.generate({ retry: true, imageUrls: [updatedImage] }))
          .status,
      ).toBe('ready');
      release.resolve(answer.replace('answer explanation', 'STALE ANSWER'));
      expect((await oldRequest).status).toBe('failed');
      await fixture.generate({ customPrompt: 'Explain' });
      expect(JSON.stringify(fixture.requests.at(-1)?.messages)).not.toContain(
        'STALE ANSWER',
      );
    } finally {
      release.resolve(answer);
      await fixture.runtime.stop();
    }
  });

  it('refreshes an automatic slide and expired OCR even in a newer session', async () => {
    const prepare = vi.fn(async () => originalImage);
    let text = 'OLD OCR';
    const { runtime, requests, generate } = await setup(
      async ({ model }) => (model === 'ocr' ? text : answer),
      prepare,
    );
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await runtime.facade.generateAnswerProposal({ problemId: 'problem' });
      clock.mockReturnValue(start + 6 * 86400000);
      await generate({ customPrompt: 'Original request' });
      expect(requests.map((r) => r.model)).toEqual(['ocr', 'vision', 'vision']);
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain('OLD OCR');

      clock.mockReturnValue(start + 8 * 86400000);
      prepare.mockResolvedValue(updatedImage);
      text = 'NEW OCR';
      const result = await generate({ retry: true });
      expect(result.status).toBe('ready');
      expect(requests.slice(3).map((r) => r.model)).toEqual(['ocr', 'vision']);
      const messages = JSON.stringify(requests.at(-1)?.messages);
      expect(messages).toContain('Original request');
      expect(messages).toContain(updatedImage);
      expect(messages).toContain('NEW OCR');
      expect(messages).not.toContain(originalImage);
      expect(messages).not.toContain('OLD OCR');
    } finally {
      clock.mockRestore();
      await runtime.stop();
    }
  });

  it('stops on slide download failure and reuses valid OCR when the retry recovers', async () => {
    const extra = 'data:image/png;base64,ZXh0cmE=';
    const prepare = vi.fn(async () => originalImage);
    const { runtime, requests, generate } = await setup(
      async ({ model }) => (model === 'ocr' ? 'Cached OCR' : answer),
      prepare,
    );
    try {
      await generate({ imageUrls: [originalImage, extra] });
      prepare.mockClear();
      await generate({ customPrompt: 'Follow-up' });
      expect(prepare).not.toHaveBeenCalled();
      prepare.mockRejectedValueOnce(new Error('Slide unavailable'));
      expect((await generate({ retry: true })).status).toBe('failed');
      expect(requests).toHaveLength(3);
      prepare.mockResolvedValue(updatedImage);
      expect((await generate({ retry: true })).status).toBe('ready');
      expect(requests.slice(3).map((r) => r.model)).toEqual(['vision']);
      const messages = JSON.stringify(requests.at(-1)?.messages);
      expect(messages).toContain('Follow-up');
      expect(messages).toContain(extra);
      expect(messages).toContain('Cached OCR');
      expect(messages).toContain(updatedImage);
      expect(messages).not.toContain(originalImage);
    } finally {
      await runtime.stop();
    }
  });

  it('retries a failed first slide download alongside the original attachments', async () => {
    const prepare = vi
      .fn(async () => originalImage)
      .mockRejectedValueOnce(new Error('Slide unavailable'));
    const { runtime, requests, generate } = await setup(
      async ({ model }) => (model === 'ocr' ? 'Slide OCR' : answer),
      prepare,
    );
    try {
      const first = await generate({ imageUrls: [updatedImage] });
      expect(first.status).toBe('failed');
      expect(requests).toHaveLength(0);
      expect((await generate({ retry: true })).status).toBe('ready');
      expect(requests.map((r) => r.model)).toEqual(['ocr', 'vision']);
      const messages = JSON.stringify(requests.at(-1)?.messages);
      expect(messages).toContain(originalImage);
      expect(messages).toContain(updatedImage);
      expect(messages).toContain('Slide OCR');
    } finally {
      await runtime.stop();
    }
  });

  it.each(['automatic', 'explicit'])(
    'does not resend %s images after switching to a text-only model',
    async (kind) => {
      const { runtime, requests, generate } = await setup(
        async ({ model }) => (model === 'ocr' ? 'OCR' : answer),
        async () => originalImage,
      );
      try {
        const first = await generate({});
        if (kind === 'explicit')
          await generate({ retry: true, imageUrls: [updatedImage] });
        const before = requests.length;
        await runtime.facade.updateAiProfileSelection({
          id: first.profileId,
          model: 'text',
          visionModel: 'text',
          ocrModel: 'text',
          translationModel: 'text',
          temperature: null,
        });
        expect((await generate({ customPrompt: 'Follow-up' })).status).toBe(
          'failed',
        );
        expect((await generate({ retry: true })).status).toBe('failed');
        expect(requests).toHaveLength(before);
        expect(
          (await generate({ retry: true, imageUrls: [updatedImage] })).status,
        ).toBe('ready');
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
          updatedImage,
        );
      } finally {
        await runtime.stop();
      }
    },
  );

  it('rejects a placeholder when changing from vision to independent OCR and the slide expires', async () => {
    const prepare = vi.fn(async () => originalImage);
    const { runtime, requests, generate } = await setup(
      async ({ model }) => (model === 'ocr' ? 'OLD OCR' : answer),
      prepare,
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const first = await generate({});
      expect(first.status).toBe('ready');
      await runtime.facade.updateAiProfileSelection({
        id: first.profileId,
        model: 'text',
        visionModel: 'text',
        ocrModel: 'ocr',
        translationModel: 'text',
        temperature: null,
      });
      clock.mockReturnValue(Date.now() + 8 * 86400000);
      prepare.mockRejectedValueOnce(new Error('Slide unavailable'));
      expect(await generate({ retry: true })).toMatchObject({
        status: 'failed',
        failureReason: expect.stringContaining('题目缺少文字题干'),
      });
      expect(requests).toHaveLength(2);
    } finally {
      clock.mockRestore();
      await runtime.stop();
    }
  });

  it('keeps an explicit replacement image on subsequent retries', async () => {
    const prepare = vi.fn(async () => originalImage);
    const { runtime, requests, generate } = await setup(
      async ({ model }) => (model === 'ocr' ? 'OCR' : answer),
      prepare,
    );
    try {
      await generate({});
      prepare.mockClear();
      await generate({ retry: true, imageUrls: [updatedImage] });
      await generate({ retry: true });
      expect(prepare).not.toHaveBeenCalled();
      expect(requests.map((r) => r.model)).toEqual([
        'ocr',
        'vision',
        'ocr',
        'vision',
        'vision',
      ]);
      const messages = JSON.stringify(requests.at(-1)?.messages);
      expect(messages).toContain(updatedImage);
      expect(messages).not.toContain(originalImage);
    } finally {
      await runtime.stop();
    }
  });

  it('retains an accepted image for the same ID-only model on follow-up and retry', async () => {
    const { runtime, requests } = await setup(async () => answer);
    try {
      const f = runtime.facade;
      const [profile] = await f.listAiProfiles();
      const select = (model: string) =>
        f.updateAiProfileSelection({
          id: profile!.id,
          model,
          visionModel: model,
          ocrModel: model,
          translationModel: model,
          temperature: null,
        });
      await select('gpt-test');
      const input = {
        contextId: 'slide',
        sessionId: 'chat',
        customPrompt: 'Explain',
      };
      for (const extra of [
        { imageUrls: [originalImage] },
        { customPrompt: 'Follow-up' },
        { retry: true },
      ]) {
        const result = await f.generateAnswerProposal({ ...input, ...extra });
        expect(result.status).toBe('ready');
        expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
          originalImage,
        );
      }
      await select('text');
      expect(
        (await f.generateAnswerProposal({ ...input, retry: true })).status,
      ).toBe('failed');
      expect(requests).toHaveLength(3);
    } finally {
      await runtime.stop();
    }
  });
});
