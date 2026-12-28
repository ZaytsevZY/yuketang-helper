import {
  ProblemType,
  type ProblemContext,
  type Presentation,
} from '@ykt/contracts';
import { MemoryAppDataStore } from '@ykt/storage';
import { describe, expect, it, vi } from 'vitest';
import { ProblemOcrService, type OcrRecipe } from './problem-ocr-service.js';

function fixture() {
  let recipe: OcrRecipe | null = {
    profileId: 'profile',
    model: 'ocr',
    identity: 'profile:ocr',
  };
  const problem: ProblemContext = {
    id: 'p',
    lessonId: 'lesson',
    presentationId: 'deck',
    slideId: 'slide',
    type: ProblemType.SingleChoice,
    prompt: 'raw',
    options: ['raw A', 'raw B'],
    blanks: [],
    result: null,
    status: 'locked',
    unlockedAt: null,
    deadlineAt: null,
  };
  const presentation: Presentation = {
    id: 'deck',
    lessonId: 'lesson',
    title: 'deck',
    width: null,
    height: null,
    slides: [
      {
        id: 'slide',
        index: 0,
        title: '',
        imageUrl: 'https://example.com/slide.png?token=first&e=1',
        problem,
      },
    ],
  };
  const storage = new MemoryAppDataStore();
  const recognize = vi.fn(async () => ({
    text: '图片题干\nA. 图片A\nB. 图片B',
    profileId: recipe!.profileId,
    model: recipe!.model,
  }));
  const deps = {
    storage,
    recipe: async () => recipe,
    image: () => presentation.slides[0]!.imageUrl,
    recognize,
  };
  const service = new ProblemOcrService(deps);
  return {
    problem,
    presentation,
    storage,
    recognize,
    service,
    deps,
    setRecipe: (value: OcrRecipe | null) => {
      recipe = value;
    },
  };
}

describe('automatic problem OCR', () => {
  it('does not enqueue for a different active OCR profile or model', async () => {
    const f = fixture();
    for (const expected of [
      { profileId: 'other', model: 'ocr' },
      { profileId: 'profile', model: 'other' },
    ]) {
      expect(await f.service.text(f.problem, expected)).toBeNull();
    }
    expect(f.recognize).not.toHaveBeenCalled();
    f.service.stop();
  });

  it('ignores a late OCR result after the same slide is bound to a new model', async () => {
    const f = fixture();
    const pending =
      Promise.withResolvers<Awaited<ReturnType<typeof f.recognize>>>();
    f.recognize.mockReturnValueOnce(pending.promise);
    const first = f.service.text(f.problem);
    await vi.waitFor(() => expect(f.recognize).toHaveBeenCalledOnce());
    f.setRecipe({
      profileId: 'profile',
      model: 'second',
      identity: 'profile:second',
    });
    expect(await f.service.text(f.problem)).toContain('图片题干');
    pending.resolve({ profileId: 'profile', model: 'ocr', text: 'stale' });
    expect(await first).toBeNull();
    f.service.stop();
  });

  it.each([true, false])(
    'keeps the replacement page when an older recipe lookup finishes (configured=%s)',
    async (configured) => {
      const f = fixture();
      const recipe = await f.deps.recipe();
      const pending = Promise.withResolvers<OcrRecipe | null>();
      vi.spyOn(f.deps, 'recipe').mockReturnValueOnce(pending.promise);
      const older = f.service.text(f.problem);
      f.presentation.slides[0]!.imageUrl += '&page=2';
      const current = await f.service.text(f.problem);
      pending.resolve(configured ? recipe : null);
      expect(await older).toBeNull();
      expect(f.recognize).toHaveBeenCalledOnce();
      expect(f.service.peek(f.problem)?.text).toBe(current);
      f.service.stop();
    },
  );

  it('skips a removed image and uses a renewed signature after recipe lookup', async () => {
    const f = fixture();
    const slide = f.presentation.slides[0]!;
    const initial = slide.imageUrl!;
    const removed = f.service.text(f.problem);
    slide.imageUrl = null;
    expect(await removed).toBeNull();
    expect(f.recognize).not.toHaveBeenCalled();

    slide.imageUrl = initial;
    const renewed = f.service.text(f.problem);
    slide.imageUrl = initial.replace('first', 'renewed');
    expect(await renewed).toContain('图片题干');
    expect(f.recognize).toHaveBeenCalledOnce();
    expect(f.recognize.mock.calls[0]?.at(0)).toBe(slide.imageUrl);
    f.service.stop();
  });

  it('deduplicates repeated collection and analysis and reuses persistent cache across signed URL renewal and restart', async () => {
    const f = fixture();
    await f.service.enqueuePresentation(f.presentation);
    await Promise.all([
      f.service.enqueuePresentation(f.presentation),
      f.service.text(f.problem),
      f.service.text(f.problem),
    ]);
    expect(f.recognize).toHaveBeenCalledTimes(1);
    expect(f.service.peek(f.problem)).toMatchObject({
      status: 'ready',
      text: expect.stringContaining('A. 图片A'),
    });
    f.service.stop();
    f.presentation.slides = [
      {
        ...f.presentation.slides[0]!,
        imageUrl: 'https://example.com/slide.png?token=renewed&e=2',
      },
    ];
    const second = new ProblemOcrService(f.deps);
    expect(await second.text(f.problem)).toContain('图片题干');
    expect(f.recognize).toHaveBeenCalledTimes(1);
    second.stop();
  });

  it('expires fresh and restored tasks at the same deadline and deduplicates refreshes', async () => {
    const f = fixture();
    const second = new ProblemOcrService(f.deps);
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      await f.service.text(f.problem);
      now.mockReturnValue(start + 6 * 86400_000);
      await second.text(f.problem);
      expect(f.recognize).toHaveBeenCalledTimes(1);
      now.mockReturnValue(start + 7 * 86400_000);
      expect(f.service.peek(f.problem)).toBeUndefined();
      await Promise.all([second.text(f.problem), second.text(f.problem)]);
      expect(f.recognize).toHaveBeenCalledTimes(2);
      expect(second.peek(f.problem)?.status).toBe('ready');
    } finally {
      now.mockRestore();
      f.service.stop();
      second.stop();
    }
  });

  it('does not call the endpoint before a profile is configured, and rescans after configuration', async () => {
    const f = fixture();
    f.setRecipe(null);
    await f.service.enqueuePresentation(f.presentation);
    expect(f.service.peek(f.problem)?.status).toBe('unavailable');
    expect(await f.service.text(f.problem)).toBeNull();
    expect(f.recognize).not.toHaveBeenCalled();
    f.setRecipe({
      profileId: 'profile',
      model: 'ocr',
      identity: 'profile:ocr',
    });
    expect(await f.service.text(f.problem)).toContain('图片题干');
    f.service.stop();
  });

  it('does not cache failures as text or loop retry; a deliberate lesson re-entry retries them', async () => {
    const f = fixture();
    f.recognize.mockRejectedValueOnce(new Error('network timeout'));
    expect(await f.service.text(f.problem)).toBeNull();
    await f.service.enqueuePresentation(f.presentation);
    expect(await f.service.text(f.problem)).toBeNull();
    expect(f.recognize).toHaveBeenCalledTimes(1);
    await f.service.enqueuePresentation(f.presentation, true);
    expect(await f.service.text(f.problem)).toContain('图片题干');
    expect(f.recognize).toHaveBeenCalledTimes(2);
    f.service.stop();
  });

  it('invalidates stale OCR on image or model changes and does not mutate canonical options', async () => {
    const f = fixture();
    await f.service.text(f.problem);
    f.presentation.slides = [
      {
        ...f.presentation.slides[0]!,
        imageUrl: 'https://example.com/changed.png',
      },
    ];
    expect(f.service.peek(f.problem)).toBeUndefined();
    await f.service.text(f.problem);
    f.setRecipe({
      profileId: 'profile',
      model: 'ocr-v2',
      identity: 'profile:ocr-v2',
    });
    await f.service.text(f.problem);
    expect(f.recognize).toHaveBeenCalledTimes(3);
    expect(f.problem.options).toEqual(['raw A', 'raw B']);
    f.service.stop();
  });

  it('respects opt-out while an image is loading', async () => {
    const f = fixture();
    let enabled = true;
    const service = new ProblemOcrService({
      ...f.deps,
      autoEnabled: async () => enabled,
      prepareImage: async (url) => {
        enabled = false;
        return url;
      },
    });
    await service.enqueuePresentation(f.presentation);
    await vi.waitFor(() =>
      expect(service.peek(f.problem)?.status).toBe('unavailable'),
    );
    expect(f.deps.recognize).not.toHaveBeenCalled();
    service.stop();
    f.service.stop();
  });

  it('limits simultaneous OCR and prioritizes the analyzed problem over waiting background pages', async () => {
    const f = fixture();
    const tasks: {
      url: string;
      resolve: (result: {
        text: string;
        profileId: string;
        model: string;
      }) => void;
    }[] = [];
    const service = new ProblemOcrService({
      ...f.deps,
      image: (problem) => `https://example.com/${problem.id}.png`,
      recognize: vi.fn(
        (url: string) =>
          new Promise((resolve) => {
            tasks.push({ url, resolve });
          }),
      ),
    });
    const problems = Array.from({ length: 5 }, (_, i) => ({
      ...f.problem,
      id: `p${i}`,
      slideId: `s${i}`,
    }));
    await service.enqueuePresentation({
      ...f.presentation,
      slides: problems.map((problem, index) => ({
        id: problem.slideId,
        index,
        title: '',
        imageUrl: `https://example.com/${problem.id}.png`,
        problem,
      })),
    });
    await vi.waitFor(() => expect(tasks).toHaveLength(2));
    const selected = service.text(problems[4]!);
    await Promise.resolve();
    await Promise.resolve();
    tasks[0]!.resolve({ text: 'first', profileId: 'profile', model: 'ocr' });
    await vi.waitFor(() => expect(tasks).toHaveLength(3));
    expect(tasks[2]!.url).toContain('p4');
    tasks[2]!.resolve({ text: 'priority', profileId: 'profile', model: 'ocr' });
    expect(await selected).toBe('priority');
    service.stop();
    f.service.stop();
  });
});

describe('OCR reuse by prepared image content', () => {
  const image = 'data:image/png;base64,aW1hZ2U=';
  it('reuses identical bytes after a URL change and restart without extending expiry', async () => {
    const f = fixture();
    const prepareImage = vi.fn(async () => image);
    const slide = f.presentation.slides[0]!;
    const open = () => new ProblemOcrService({ ...f.deps, prepareImage });
    let service = open();
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const text = await service.text(f.problem);
      expect(text).toContain('图片题干');
      service.stop();
      service = open();
      now.mockReturnValue(start + 6 * 86400_000);
      slide.imageUrl = 'https://second.invalid/other.jpg';
      prepareImage.mockResolvedValueOnce(image.replace('png', 'jpeg'));
      expect(await service.text(f.problem)).toBe(text);
      expect(f.recognize).toHaveBeenCalledOnce();
      expect(prepareImage).toHaveBeenCalledTimes(2);
      service.stop();
      service = open();
      expect(await service.text(f.problem)).toBe(text);
      expect(prepareImage).toHaveBeenCalledTimes(2);
      now.mockReturnValue(start + 7 * 86400_000);
      expect(service.peek(f.problem)).toBeUndefined();
      expect(await service.text(f.problem)).toBe(text);
      expect(f.recognize).toHaveBeenCalledTimes(2);
      expect(prepareImage).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
      service.stop();
    }
  });

  it.each([true, false])(
    'keeps edits only after verifying identical bytes, question and owner (early edit=%s)',
    async (early) => {
      const f = fixture();
      let owner = 'owner';
      const prepareImage = vi.fn(async () => image);
      const service = new ProblemOcrService({
        ...f.deps,
        prepareImage,
        ownerScope: () => owner,
      });
      const slide = f.presentation.slides[0]!;
      const p = f.problem;
      if (!early) await service.text(p);
      const edit = service.review(p, {
        lessonId: p.lessonId,
        problemId: p.id,
        revision: service.review(p).ocrRevision!,
        correction: {
          prompt: 'corrected',
          options: [
            { key: 'A', text: 'first' },
            { key: 'B', text: 'second' },
          ],
        },
      });
      if (early) {
        await service.text(p);
        expect(service.review(p).ocr?.corrected).toBe(true);
      }
      slide.imageUrl = 'https://second.invalid/identical.png';
      expect(service.review(p).ocr?.corrected).toBeFalsy();
      await service.text(p);
      expect(service.review(p).ocrRevision).toBe(edit.ocrRevision);
      expect(service.review(p).ocr?.prompt).toBe('corrected');
      owner = 'changed';
      expect(service.review(p).ocr?.corrected).toBeFalsy();
      owner = 'owner';
      expect(
        service.review({ ...p, prompt: 'new' }).ocr?.corrected,
      ).toBeFalsy();
      slide.imageUrl = 'https://third.invalid/changed.png';
      prepareImage.mockResolvedValueOnce('data:image/png;base64,Y2hhbmdlZA==');
      await service.text(p);
      expect(service.review(p).ocr?.corrected).toBeFalsy();
      expect(f.recognize).toHaveBeenCalledTimes(2);
      service.stop();
    },
  );

  it('does not revive a correction after the same address serves new bytes', async () => {
    const f = fixture();
    const prepareImage = vi.fn(async () => image);
    const service = new ProblemOcrService({ ...f.deps, prepareImage });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const p = { ...f.problem, options: [] };
    try {
      await service.text(p);
      service.review(p, {
        lessonId: p.lessonId,
        problemId: p.id,
        revision: service.review(p).ocrRevision!,
        correction: {
          prompt: 'old',
          options: [
            { key: 'A', text: 'first' },
            { key: 'B', text: 'second' },
          ],
        },
      });
      now.mockReturnValue(Date.now() + 7 * 86400_000);
      prepareImage.mockResolvedValueOnce('data:image/png;base64,Y2hhbmdlZA==');
      await service.text(p);
      expect(service.review(p).ocr?.corrected).toBeFalsy();
      now.mockReturnValue(Date.now() + 7 * 86400_000);
      expect(service.review(p).ocr?.corrected).toBeFalsy();
    } finally {
      now.mockRestore();
      service.stop();
    }
  });

  it('shares one recognition for simultaneous downloads and rejects stale bindings', async () => {
    const f = fixture();
    const service = new ProblemOcrService({
      ...f.deps,
      prepareImage: async () => image,
    });
    const gate =
      Promise.withResolvers<Awaited<ReturnType<typeof f.recognize>>>();
    f.recognize.mockReturnValueOnce(gate.promise);
    const old = service.text(f.problem);
    await vi.waitFor(() => expect(f.recognize).toHaveBeenCalledOnce());
    f.presentation.slides[0]!.imageUrl = 'https://second.invalid/new.png';
    const current = service.text(f.problem);
    gate.resolve({ text: 'verified', profileId: 'profile', model: 'ocr' });
    expect(await old).toBeNull();
    expect(await current).toBe('verified');
    expect(f.recognize).toHaveBeenCalledOnce();
    service.stop();
  });

  it('separates changed bytes and profiles and never persists failed recognition', async () => {
    const f = fixture();
    const slide = f.presentation.slides[0]!;
    const prepareImage = vi.fn(async () => image);
    const service = new ProblemOcrService({ ...f.deps, prepareImage });
    f.recognize.mockRejectedValueOnce(new Error('temporary failure'));
    expect(await service.text(f.problem)).toBeNull();
    slide.imageUrl = 'https://second.invalid/retry.png';
    expect(await service.text(f.problem)).toContain('图片题干');
    slide.imageUrl = 'https://third.invalid/different.png';
    prepareImage.mockResolvedValueOnce('data:image/png;base64,Y2hhbmdlZA==');
    expect(await service.text(f.problem)).toContain('图片题干');
    f.setRecipe({
      profileId: 'profile',
      model: 'ocr',
      identity: 'other-provider',
    });
    expect(await service.text(f.problem)).toContain('图片题干');
    expect(f.recognize).toHaveBeenCalledTimes(4);
    service.stop();
  });

  it.each([
    'https://same.invalid/',
    'data:image/png;base64,',
    'data:image/png;base64,!?',
  ])('does not share unavailable image bytes (%s)', async (prepared) => {
    const f = fixture();
    const service = new ProblemOcrService({
      ...f.deps,
      prepareImage: async () => prepared,
    });
    await service.text(f.problem);
    f.presentation.slides[0]!.imageUrl = 'https://second.invalid/new.png';
    await service.text(f.problem);
    expect(f.recognize).toHaveBeenCalledTimes(2);
    service.stop();
  });
});
