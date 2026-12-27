import { ProblemType } from '@ykt/contracts';
import { expect, it, vi } from 'vitest';
import { BackendRuntime } from '../runtime.js';

const image = 'https://fixture.invalid/slide.png?token=PRIVATE-IMAGE';

async function fixture(
  usage: (model: string) => unknown,
  images: readonly (string | null)[] = [null],
) {
  const calls: string[] = [];
  const runtime = new BackendRuntime({
    fetcher: async (url, init) => {
      if (String(url).endsWith('/models'))
        return Response.json({
          data: [
            { id: 'text', input_modalities: ['text'] },
            { id: 'vision', input_modalities: ['image'] },
            { id: 'ocr', input_modalities: ['image'] },
          ],
        });
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      calls.push(model);
      const content = model === 'ocr' ? '题面 A. 甲 B. 乙' : '{"answer":"A"}';
      return Response.json({
        choices: [{ message: { content } }],
        usage: await usage(model),
      });
    },
  });
  await runtime.start();
  const lesson = runtime.lessons.upsertLesson({
    id: 'lesson',
    title: 'Test',
    status: 'active',
  });
  lesson.upsertPresentation({
    id: 'deck',
    lessonId: 'lesson',
    title: '',
    width: null,
    height: null,
    slides: images.map((imageUrl, index) => ({
      id: 'slide' + index,
      index,
      title: '',
      imageUrl,
      problem: {
        id: 'problem' + index,
        lessonId: 'lesson',
        presentationId: 'deck',
        slideId: 'slide' + index,
        type: ProblemType.SingleChoice,
        prompt: 'PRIVATE-QUESTION',
        options: ['A', 'B'],
        blanks: [],
        result: null,
      },
    })),
  });
  const [profile] = await runtime.facade.connectAiProfile({
    baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'PRIVATE-KEY',
  });
  await runtime.facade.updateAiProfileSelection({
    id: profile!.id,
    model: 'text',
    visionModel: images[0] ? 'text' : 'vision',
    ocrModel: 'ocr',
    translationModel: 'text',
    temperature: null,
  });
  return {
    runtime,
    calls,
    generate: runtime.facade.generateAnswerProposal.bind(runtime.facade),
  };
}

it('counts the final messages including history, without storing or echoing request inputs', async () => {
  const { runtime, generate, calls } = await fixture(() => ({
    prompt_tokens: 12,
    completion_tokens: 0,
    total_tokens: 12,
    extra: 'PRIVATE-FIELD',
  }));
  try {
    const input = {
      sessionId: 's',
      contextId: 'c',
      customPrompt: 'PRIVATE-TEXT',
    };
    const first = await generate({ ...input, imageUrls: Array(7).fill(image) });
    const next = await generate({ ...input, customPrompt: 'more' });
    expect(calls).toEqual(['vision', 'vision']);
    expect(first.requestReport).toMatchObject({ images: 6, messages: 2 });
    expect(next.requestReport).toEqual({
      elapsedMs: expect.any(Number),
      images: 6,
      messages: 4,
      ocrCalls: 0,
      ocrReuse: null,
      ocrTokens: 0,
      modelUsage: { input: 12, output: 0, total: 12 },
    });
    expect(JSON.stringify(first.requestReport)).not.toContain('PRIVATE-');
    const { documents, logs } = await runtime.dataStore.exportData();
    expect(JSON.stringify({ documents, logs })).not.toMatch(
      /requestReport|PRIVATE-/,
    );
  } finally {
    await runtime.stop();
  }
});

it('counts failed OCR calls but never fills gaps in provider usage with estimates', async () => {
  let count = 0;
  const { runtime, calls, generate } = await fixture((model) => {
    if (model !== 'ocr')
      return { input_tokens: 5, output_tokens: 2, total_tokens: -1 };
    if (++count === 1) return { total_tokens: 10 };
    throw new Error('No response');
  });
  try {
    const reply = await generate({
      problemId: 'problem0',
      imageUrls: [image, image],
    });
    expect(calls).toEqual(['ocr', 'ocr', 'vision']);
    expect(reply.requestReport).toMatchObject({
      images: 2,
      ocrCalls: 2,
      ocrTokens: null,
      modelUsage: { input: 5, output: 2, total: null },
    });
  } finally {
    await runtime.stop();
  }
});

it('attributes a shared OCR call only to its creator and distinguishes later cache hits', async () => {
  const gate = Promise.withResolvers<{ total_tokens: number }>();
  const { runtime, generate, calls } = await fixture(
    (model) => (model === 'ocr' ? gate.promise : undefined),
    [image],
  );
  const lookup = vi.spyOn(runtime.problemOcr, 'text');
  const start = () => generate({ problemId: 'problem0' });
  try {
    const creator = start();
    await vi.waitFor(() => expect(calls).toEqual(['ocr']));
    const shared = start();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    gate.resolve({ total_tokens: 31 });
    expect((await creator).requestReport).toMatchObject({
      images: 0,
      ocrCalls: 1,
      ocrTokens: 31,
      ocrReuse: null,
      modelUsage: null,
    });
    expect((await shared).requestReport).toMatchObject({
      ocrCalls: 0,
      ocrReuse: 'shared',
    });
    expect((await start()).requestReport).toMatchObject({
      ocrCalls: 0,
      ocrReuse: 'cache',
    });
    expect(calls).toEqual(['ocr', 'text', 'text', 'text']);
  } finally {
    gate.resolve({ total_tokens: 31 });
    await runtime.stop();
  }
});

it('keeps queued OCR work with its own request when another task releases the slot', async () => {
  const gate = Promise.withResolvers<{ total_tokens: number }>();
  const images = [0, 1, 2].map((i) => image + '&page=' + i);
  const { runtime, calls, generate } = await fixture(
    (model) => (model === 'ocr' ? gate.promise : undefined),
    images,
  );
  try {
    const pending = images.map((_, i) =>
      generate({ problemId: 'problem' + i }),
    );
    await vi.waitFor(() => expect(calls).toEqual(['ocr', 'ocr']));
    gate.resolve({ total_tokens: 17 });
    for (const reply of await Promise.all(pending)) {
      expect(reply.requestReport).toMatchObject({
        ocrCalls: 1,
        ocrTokens: 17,
        ocrReuse: null,
      });
    }
  } finally {
    gate.resolve({ total_tokens: 17 });
    await runtime.stop();
  }
});

it('flags a timed-out wait even when the queued OCR call starts after the report', async () => {
  const images = Array.from({ length: 6 }, (_, i) => image + '&page=' + i);
  const { runtime, calls, generate } = await fixture(
    (model) =>
      model === 'ocr'
        ? new Promise((resolve) =>
            setTimeout(() => resolve({ total_tokens: 17 }), 48000),
          )
        : undefined,
    images,
  );
  vi.useFakeTimers();
  try {
    const pending = images.map((_, i) =>
      generate({ problemId: 'problem' + i }),
    );
    await vi.advanceTimersByTimeAsync(91_000);
    const reports = (await Promise.all(pending)).map(
      (item) => item.requestReport,
    );
    const queued = reports.filter((r) => r?.ocrCalls === 0);
    expect(queued).toHaveLength(2);
    for (const report of queued)
      expect(report).toMatchObject({ ocrWaitTimedOut: true, ocrTokens: null });
    expect(calls.filter((model) => model === 'ocr')).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.filter((model) => model === 'ocr')).toHaveLength(6);
    expect(queued[0]?.ocrCalls).toBe(0);
  } finally {
    vi.useRealTimers();
    await runtime.stop();
  }
});
