import { ProblemType, type ProblemOcr } from '@ykt/contracts';
import {
  BrowserLessonCollector,
  YuketangActiveClient,
  type ActiveHttpRequest,
} from '@ykt/routing';
import { MemoryAppDataStore } from '@ykt/storage';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryLessonRepository } from './repositories/lesson-repository.js';
import { ActiveLessonService } from './services/active-lesson-service.js';

const deadline = 1_800_000_060_000;
const input = { problemId: 'q', answer: 'A' };

async function setup(getOcr?: () => ProblemOcr | undefined) {
  let now = deadline - 50;
  const load = vi.fn(async () => ({
    cookieHeader: '',
    bearerToken: null,
    userId: null,
  }));
  const request = vi.fn(async (_req: ActiveHttpRequest) => ({
    status: 200,
    headers: {},
    body: { code: 0, data: { success: ['q', 'other'] } },
  }));
  const client = new YuketangActiveClient({
    credentials: { load },
    transport: { request },
    browserCollector: new BrowserLessonCollector(),
  });
  vi.spyOn(client, 'listLessons').mockResolvedValue(
    ['lesson', 'next'].map((id) => ({
      id,
      title: id,
      status: 'active' as const,
      classroomId: null,
      presentationId: null,
    })),
  );
  const repo = new InMemoryLessonRepository();
  const service = new ActiveLessonService(
    client,
    repo,
    new MemoryAppDataStore(),
    { now: () => now },
    undefined,
    undefined,
    getOcr,
  );
  await service.refreshLessons('pro');
  await service.connectLesson('pro', 'lesson');
  const session = repo.getSession('lesson')!;
  const question = {
    id: 'q',
    lessonId: 'lesson',
    presentationId: 'deck',
    slideId: 'page',
    type: ProblemType.SingleChoice,
    prompt: 'Question',
    options: ['one', 'two'],
    blanks: [],
    result: null,
  };
  for (const id of ['q', 'other']) {
    session.upsertProblem({ ...question, id });
    session.unlockProblem(id, 'deck', 'page', deadline - 60000, deadline, now);
  }
  const beforeSend = (change: () => void | Promise<void>) => {
    load.mockImplementationOnce(async () => {
      await change();
      return { cookieHeader: '', bearerToken: null, userId: null };
    });
  };
  const advance = () => {
    now = deadline;
  };
  return { service, session, client, question, request, beforeSend, advance };
}

describe('answer dispatch', () => {
  it('uses the deadline at dispatch and requires the matching retry receipt', async () => {
    const f = await setup();
    f.beforeSend(f.advance);
    f.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: { code: 0, data: { success: ['other'] } },
    });
    await expect(f.service.submitAnswer(input)).rejects.toThrow(
      '未确认补交成功',
    );
    expect(f.request.mock.calls[0]![0].url).toMatch(/\/retry$/);
    expect(f.session.problems.get('q')?.result).toBeNull();
    await expect(f.service.submitAnswer(input)).resolves.toMatchObject({
      route: 'retry',
    });
  });
  it('observes an extended deadline before sending', async () => {
    const f = await setup();
    f.advance();
    f.beforeSend(() =>
      f.session.unlockProblem(
        'q',
        'deck',
        'page',
        deadline - 60000,
        deadline + 5000,
        deadline,
      ),
    );
    expect((await f.service.submitAnswer(input)).route).toBe('answer');
    expect(f.request.mock.calls[0]![0].url).toMatch(/\/answer$/);
  });
  it.each(['answer', 'question', 'options', 'end', 'switch'] as const)(
    'aborts on %s during header loading',
    async (change) => {
      const f = await setup();
      f.beforeSend(async () => {
        if (change === 'answer') f.session.answerProblem('q', ['B']);
        if (change === 'question')
          f.session.upsertProblem({ ...f.question, prompt: 'New' });
        if (change === 'options')
          f.session.upsertProblem({ ...f.question, options: ['two', 'one'] });
        if (change === 'end') f.session.setLessonStatus('ended');
        if (change === 'switch') await f.service.connectLesson('pro', 'next');
      });
      await expect(f.service.submitAnswer(input)).rejects.toThrow();
      expect(f.request).not.toHaveBeenCalled();
    },
  );
  it.each(['replaced', 'cleared', 'removed', 'other deck'] as const)(
    'checks the page binding in its own presentation (%s)',
    async (change) => {
      const f = await setup();
      const page = {
        id: 'page',
        index: 0,
        title: '',
        imageUrl: null,
        problem: f.question,
      };
      const deck = {
        id: 'deck',
        lessonId: 'lesson',
        title: '',
        width: null,
        height: null,
        slides: [page],
      };
      f.session.upsertPresentation(deck);
      f.beforeSend(() => {
        if (change === 'other deck') {
          f.session.upsertPresentation({
            ...deck,
            id: 'second',
            slides: [{ ...page, problem: null, imageUrl: 'other.png' }],
          });
          return;
        }
        const problem =
          change === 'replaced' ? { ...f.question, id: 'new' } : null;
        f.session.upsertPresentation({
          ...deck,
          slides: change === 'removed' ? [] : [{ ...page, problem }],
        });
      });
      const result = f.service.submitAnswer(input);
      if (change === 'other deck') {
        await expect(result).resolves.toMatchObject({ route: 'answer' });
      } else {
        await expect(result).rejects.toThrow('题面');
        expect(f.request).not.toHaveBeenCalled();
      }
    },
  );
  it('revalidates managed answers when OCR reports a mapping conflict', async () => {
    let ocr: ProblemOcr | undefined;
    const f = await setup(() => ocr);
    f.beforeSend(() => {
      ocr = {
        status: 'ready',
        text: '',
        message: '',
        optionMappingIssue: 'mapping conflict',
      };
    });
    await expect(
      f.service.submitAnswer({ ...input, confirmedBy: 'agent' }),
    ).rejects.toThrow('mapping conflict');
    expect(f.request).not.toHaveBeenCalled();
  });
  it('rejects reordered OCR options even if both mappings are valid', async () => {
    const ocr: ProblemOcr = {
      status: 'ready',
      message: '',
      text: 'Question',
      options: [
        { key: 'A', text: 'one' },
        { key: 'B', text: 'two' },
      ],
    };
    const f = await setup(() => ocr);
    f.beforeSend(() => {
      ocr.options = [
        { key: 'A', text: 'two' },
        { key: 'B', text: 'one' },
      ];
    });
    await expect(
      f.service.submitAnswer({ ...input, confirmedBy: 'agent' }),
    ).rejects.toThrow('OCR 题面');
    expect(f.request).not.toHaveBeenCalled();
  });
  it('rejects overlap only for the same question and releases on failure', async () => {
    const f = await setup();
    const gate = Promise.withResolvers<void>();
    f.beforeSend(() => gate.promise);
    const first = f.service.submitAnswer(input);
    try {
      await expect(f.service.submitAnswer(input)).rejects.toThrow('正在提交');
      await f.service.submitAnswer({ problemId: 'other', answer: 'A' });
      f.request.mockRejectedValueOnce(new Error('offline'));
    } finally {
      gate.resolve();
    }
    await expect(first).rejects.toThrow('offline');
    expect((await f.service.submitAnswer(input)).route).toBe('answer');
    expect(f.request).toHaveBeenCalledTimes(3);
  });
  it('rechecks the original question after refreshing the lesson token', async () => {
    const f = await setup();
    f.request.mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: { code: 50004, data: { success: [] } },
    });
    vi.spyOn(f.client, 'checkin').mockImplementationOnce(async () => {
      f.session.upsertProblem({ ...f.question, prompt: 'Different' });
      return { lessonToken: 'fresh', expiresAt: null };
    });
    await expect(f.service.submitAnswer(input)).rejects.toThrow('题面');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it.each(['before', 'after'])(
    'guards a known login change %s dispatch',
    async (when) => {
      const f = await setup();
      const identity = vi
        .spyOn(f.client.sessions, 'userId')
        .mockReturnValue('first');
      if (when === 'before') {
        f.beforeSend(() => {
          identity.mockReturnValue('second');
        });
        await expect(f.service.submitAnswer(input)).rejects.toThrow('账号');
        expect(f.request).not.toHaveBeenCalled();
      } else {
        f.request.mockImplementationOnce(async () => {
          identity.mockReturnValue('second');
          return {
            status: 200,
            headers: {},
            body: { code: 0, data: { success: ['q'] } },
          };
        });
        expect((await f.service.submitAnswer(input)).status).toBe('submitted');
      }
      expect(f.session.problems.get('q')?.result).toBeNull();
    },
  );
  it('does not overwrite a newer official result on a late receipt', async () => {
    const f = await setup();
    f.request.mockImplementationOnce(async () => {
      f.session.answerProblem('q', ['B']);
      return {
        status: 200,
        headers: {},
        body: { code: 0, data: { success: ['q'] } },
      };
    });
    expect((await f.service.submitAnswer(input)).status).toBe('submitted');
    expect(f.session.problems.get('q')?.result).toEqual(['B']);
  });
  it('stops an explicit retry if another result arrived during header loading', async () => {
    const f = await setup();
    f.session.answerProblem('q', ['B']);
    f.beforeSend(() => f.session.answerProblem('q', ['A']));
    await expect(
      f.service.submitAnswer({ ...input, forceRetry: true }),
    ).rejects.toThrow('状态已变化');
    expect(f.request).not.toHaveBeenCalled();
  });
  it('preserves a deliberate retry for a previously answered archived question', async () => {
    const f = await setup();
    f.session.setLessonStatus('ended');
    f.session.answerProblem('q', ['B']);
    expect(
      (await f.service.submitAnswer({ ...input, forceRetry: true })).route,
    ).toBe('retry');
    expect(f.session.problems.get('q')?.result).toEqual(['A']);
  });
});
