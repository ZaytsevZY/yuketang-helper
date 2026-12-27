import { afterEach, expect, it, vi } from 'vitest';
import {
  BrowserEnvironment,
  ProblemType,
  type AiModelInfo,
  type ProblemContext,
} from '@ykt/contracts';
import { BrowserLessonCollector, YuketangActiveClient } from '@ykt/routing';
import type { AiProviderCompletionRequest } from './llm/provider.js';
import { createBackendRuntime, type BackendRuntime } from './runtime.js';

const target = { lessonId: 'lesson', problemId: 'problem' };
const correction = {
  prompt: '核对过的题干 $x^2$',
  options: [
    { key: 'A', text: '负数' },
    { key: 'B', text: '正数' },
  ],
};
let runtime: BackendRuntime;
afterEach(async () => runtime.stop());

async function setup() {
  const complete = vi.fn(
    async (_request: AiProviderCompletionRequest) => '{"answer":"B"}',
  );
  const load = vi.fn(async () => ({
    cookieHeader: 'sessionid=initial; user_id=first',
    bearerToken: null,
    userId: 'first' as string | null,
  }));
  const submit = vi.fn(async () => ({
    status: 200,
    headers: {},
    body: { code: 0 },
  }));
  const client = new YuketangActiveClient({
    credentials: { load },
    browserCollector: new BrowserLessonCollector(),
    transport: { request: submit },
  });
  vi.spyOn(client, 'listLessons').mockResolvedValue([
    {
      id: 'lesson',
      title: 'test',
      status: 'active',
      classroomId: null,
      presentationId: null,
    },
  ]);
  const model = {
    id: 'vision',
    name: 'vision',
    ownedBy: 'test',
    created: null,
    inputModalities: ['text', 'image'],
    outputModalities: ['text'],
    supportedParameters: [],
    contextWindow: null,
    outputLimit: null,
  } satisfies AiModelInfo;
  runtime = createBackendRuntime({
    activeClient: client,
    aiProviders: [
      { id: 'fixture', discoverModels: async () => [model], complete },
    ],
  });
  await runtime.start();
  await client.sessions.headers(BrowserEnvironment.Pro);
  await runtime.facade.refreshLessons(BrowserEnvironment.Pro);
  await runtime.facade.connectLesson(BrowserEnvironment.Pro, 'lesson');
  await runtime.facade.connectAiProfile({
    providerId: 'fixture',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test',
  });
  const session = runtime.lessons.upsertLesson({
    id: 'lesson',
    status: 'active',
    title: 'test',
  });
  const problem = {
    id: 'problem',
    lessonId: 'lesson',
    slideId: 'slide',
    presentationId: 'deck',
    type: ProblemType.SingleChoice,
    prompt: '接口占位题干',
    options: ['一', '二'],
    blanks: [],
    result: null,
  };
  session.upsertProblem(problem);
  session.unlockProblem(
    'problem',
    'deck',
    'slide',
    Date.now(),
    null,
    Date.now(),
  );
  const peek = vi.spyOn(runtime.problemOcr, 'peek').mockReturnValue({
    status: 'ready',
    text: '机器题干\nA. 甲\nB. 乙',
    prompt: '机器题干',
    message: '',
    options: [
      { key: 'A', text: '甲' },
      { key: 'B', text: '乙' },
    ],
  });
  const facade = runtime.facade;
  const original = await facade.getProblem('problem');
  const save = (p: ProblemContext = original) =>
    facade.editProblemOcr({ ...target, revision: p.ocrRevision!, correction });
  return {
    facade,
    original,
    save,
    session,
    problem,
    complete,
    submit,
    peek,
    client,
    load,
  };
}

it('uses only the reviewed text for analysis, including retries, then restores the original OCR', async () => {
  const { facade, original, save, complete, submit } = await setup();
  const old = await facade.generateAnswerProposal(target);
  const reviewed = await save();
  expect(reviewed.ocr).toMatchObject({
    ...correction,
    corrected: true,
    originalText: original.ocr!.text,
  });
  await expect(
    facade.submitAnswer({
      problemId: target.problemId,
      answer: 'B',
      proposalId: old.id,
      confirmedBy: 'user',
    }),
  ).rejects.toThrow('题面已变化');
  expect(submit).not.toHaveBeenCalled();
  complete.mockClear();
  const request = {
    ...target,
    sessionId: 'corrected',
    imageUrls: ['data:image/png;base64,Zg=='],
  };
  for (const retry of [false, true]) {
    const next = await facade.generateAnswerProposal({ ...request, retry });
    expect(next).toMatchObject({
      status: 'ready',
      answer: ['B'],
      ocrRevision: reviewed.ocrRevision,
    });
    const prompt = JSON.stringify(complete.mock.calls.at(-1)![0].messages);
    expect(prompt).toContain('核对过的题干');
    expect(prompt).toContain('B. 正数');
    expect(prompt).not.toMatch(/image_url|机器题干|接口占位题干/);
  }
  expect(complete).toHaveBeenCalledTimes(2);
  const restored = await facade.editProblemOcr({
    ...target,
    revision: reviewed.ocrRevision!,
    correction: null,
  });
  expect(restored.ocr).toEqual(original.ocr);
  expect(restored.ocrRevision).not.toBe(original.ocrRevision);
  expect(
    await facade.generateAnswerProposal({ ...request, retry: true }),
  ).toMatchObject({ status: 'failed' });
  await expect(save()).rejects.toThrow('题面已变化');
  expect(complete).toHaveBeenCalledTimes(2);
});

it('keeps a review across signature renewal but drops it for a different image', async () => {
  const { facade, session, problem, save } = await setup();
  const src = 'https://example.test/slide?';
  const slide = {
    id: problem.slideId,
    index: 0,
    title: '',
    imageUrl: src + 'e=1&X-Amz-Signature=first&X-Amz-Date=1',
    problem,
  };
  session.upsertPresentation({
    id: problem.presentationId,
    lessonId: problem.lessonId,
    title: '',
    width: null,
    height: null,
    slides: [slide],
  });
  const get = () => facade.getProblem(problem.id);
  const reviewed = await save(await get());
  slide.imageUrl = src + 'e=1&X-Amz-Signature=next&X-Amz-Date=2';
  expect((await get()).ocrRevision).toBe(reviewed.ocrRevision);
  slide.imageUrl = src + 'e=2';
  expect((await get()).ocr?.corrected).toBeFalsy();
  const next = await save(await get());
  slide.imageUrl = src + 'e=3';
  expect((await get()).ocrRevision).not.toBe(next.ocrRevision);
  expect((await get()).ocr?.corrected).toBeFalsy();
});

it('rereads the slide after checking the owner of a reviewed problem', async () => {
  const { facade, session, problem, save, peek } = await setup();
  const slide = {
    id: problem.slideId,
    index: 0,
    title: '',
    imageUrl: 'first',
    problem,
  };
  session.upsertPresentation({
    id: problem.presentationId,
    lessonId: problem.lessonId,
    title: '',
    width: null,
    height: null,
    slides: [slide],
  });
  const edited = await save(await facade.getProblem(problem.id));
  const pending = facade.getProblem(problem.id);
  slide.imageUrl = 'replacement';
  peek.mockReturnValue(undefined);
  const current = await pending;
  expect(current.ocr).toBeUndefined();
  expect(current.ocrRevision).not.toBe(edited.ocrRevision);
  expect(current).toEqual((await facade.listProblems(problem.lessonId))[0]);
});

it('rejects a legacy suggestion without a revision after a save or restore', async () => {
  const { facade, save, submit } = await setup();
  await runtime.dataStore.putDocument({
    key: 'ai:proposal:legacy',
    kind: 'answer-proposal',
    value: {
      id: 'legacy',
      problemId: 'problem',
      status: 'ready',
      answer: ['B'],
    },
    updatedAt: new Date().toISOString(),
    expiresAt: null,
  });
  const adopt = () =>
    facade.submitAnswer({
      problemId: target.problemId,
      answer: 'B',
      proposalId: 'legacy',
      confirmedBy: 'user',
    });
  const edited = await save();
  await expect(adopt()).rejects.toThrow('题面已变化');
  await facade.editProblemOcr({
    ...target,
    revision: edited.ocrRevision!,
    correction: null,
  });
  await expect(adopt()).rejects.toThrow('题面已变化');
  expect(submit).not.toHaveBeenCalled();
});

it('lets users refine unknown option counts and validates the generated letters', async () => {
  const { problem, session, facade, save, peek, complete } = await setup();
  session.upsertProblem({ ...problem, options: [] });
  peek.mockReturnValue(undefined);
  const edited = await save(await facade.getProblem(problem.id));
  peek.mockReturnValue({
    status: 'ready',
    text: 'OCR',
    message: '',
    options: [
      ...correction.options,
      { key: 'C', text: '丙' },
      { key: 'D', text: '丁' },
    ],
  });
  const options = [...correction.options, { key: 'C', text: '第三项' }];
  const next = await facade.editProblemOcr({
    ...target,
    revision: edited.ocrRevision!,
    correction: { ...correction, options },
  });
  expect(next.ocr?.options).toEqual(options);
  complete.mockResolvedValueOnce('{"answer":"D"}');
  expect(await facade.generateAnswerProposal(target)).toMatchObject({
    status: 'failed',
    answer: null,
  });
});

it('discards delayed replies after an edit and fails closed on outdated requests', async () => {
  const { facade, original, save, complete } = await setup();
  const pending = Promise.withResolvers<string>();
  complete.mockImplementationOnce(() => pending.promise);
  const result = facade.generateAnswerProposal(target);
  await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  await save();
  pending.resolve('{"answer":"A"}');
  expect(await result).toMatchObject({
    status: 'failed',
    answer: null,
    failureReason: expect.stringContaining('题面已变化'),
  });
  await expect(
    facade.generateAnswerProposal({
      ...target,
      ocrRevision: original.ocrRevision,
    }),
  ).rejects.toThrow('题面已变化');
  expect(complete).toHaveBeenCalledTimes(1);
});

it('keeps the automatic mapping warning and rejects missing, shuffled or duplicated option labels', async () => {
  const { facade, original, save, peek } = await setup();
  const [a, b] = correction.options;
  for (const options of [
    [a],
    [b, a],
    [a, a],
    [a, { key: 'B', text: ' ' }],
    [],
  ]) {
    await expect(
      facade.editProblemOcr({
        ...target,
        revision: original.ocrRevision!,
        correction: { ...correction, options },
      }),
    ).rejects.toThrow('选项');
  }
  peek.mockReturnValue({
    status: 'ready',
    message: '',
    text: '识别不完整',
    optionMappingIssue: '选项对照异常',
  });
  expect((await save()).ocr?.optionMappingIssue).toBe('选项对照异常');
  expect(
    await facade.validateAnswer({
      problemId: 'problem',
      answer: 'A',
      confirmedBy: 'agent',
      allowOcrMappingMismatch: true,
    }),
  ).toMatchObject({ valid: false, issues: ['选项对照异常'] });
});

it('isolates questions, lessons, replacements and refreshed users even when IDs repeat', async () => {
  const { facade, session, problem, original, save, client } = await setup();
  const edited = await save();
  session.upsertProblem({ ...problem, id: 'other' });
  runtime.lessons
    .upsertLesson({ id: 'other', status: 'active', title: 'test' })
    .upsertProblem({ ...problem, lessonId: 'other' });
  expect(
    (await facade.listProblems('other'))[0]?.ocr?.corrected,
  ).toBeUndefined();
  expect(
    (await facade.listProblems('lesson'))[1]?.ocr?.corrected,
  ).toBeUndefined();
  await expect(
    facade.editProblemOcr({
      ...target,
      lessonId: 'other',
      revision: original.ocrRevision!,
      correction,
    }),
  ).rejects.toThrow('题面已变化');
  vi.spyOn(client, 'getUser').mockResolvedValue({ id: 'new', name: 'offline' });
  await facade.refreshUser(BrowserEnvironment.Standard);
  expect((await facade.listProblems('lesson'))[0]?.ocr?.corrected).toBe(true);
  await facade.refreshUser(BrowserEnvironment.Pro);
  expect(
    (await facade.listProblems('lesson'))[0]?.ocr?.corrected,
  ).toBeUndefined();
  await expect(save(edited)).rejects.toThrow('题面已变化');
  const current = (await facade.listProblems('lesson'))[0]!;
  session.upsertProblem({ ...problem, prompt: 'replacement' });
  await expect(save(current)).rejects.toThrow('题面已变化');
});

it.each([true, false])(
  'blocks edits while loading credentials and releases on completion (success=%s)',
  async (success) => {
    const { facade, save, submit, load, session, problem } = await setup();
    const edited = await save();
    const proposal = await facade.generateAnswerProposal(target);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    load.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      if (!success) throw new Error('offline');
      return { cookieHeader: '', bearerToken: null, userId: 'first' };
    });
    const result = facade.submitAnswer({
      ...target,
      answer: 'B',
      proposalId: proposal.id,
      confirmedBy: 'user',
    });
    await entered.promise;
    try {
      await expect(save(edited)).rejects.toThrow('正在提交');
      await expect(
        facade.editProblemOcr({
          ...target,
          revision: edited.ocrRevision!,
          correction: null,
        }),
      ).rejects.toThrow('正在提交');
      session.upsertProblem({ ...problem, id: 'other' });
      const other = await facade.getProblem('other');
      await facade.editProblemOcr({
        ...target,
        problemId: 'other',
        revision: other.ocrRevision!,
        correction,
      });
    } finally {
      resume.resolve();
    }
    if (success)
      await expect(result).resolves.toMatchObject({ status: 'submitted' });
    else await expect(result).rejects.toThrow('offline');
    expect(submit).toHaveBeenCalledTimes(success ? 1 : 0);
    await expect(save(edited)).resolves.toMatchObject({
      ocr: { corrected: true },
    });
  },
);

it.each(['before', 'during'])(
  'invalidates reviews and proposals when credentials change %s submission',
  async (timing) => {
    const { facade, save, load, client, submit, complete } = await setup();
    const edited = await save();
    const proposal = await facade.generateAnswerProposal(target);
    load.mockResolvedValue({
      cookieHeader: '',
      bearerToken: null,
      userId: 'second',
    });
    if (timing === 'before')
      await client.sessions.headers(BrowserEnvironment.Pro);
    await expect(
      facade.submitAnswer({
        ...target,
        answer: 'B',
        proposalId: proposal.id,
        confirmedBy: 'user',
      }),
    ).rejects.toThrow(/题面已变化|账号已变化/);
    expect(submit).not.toHaveBeenCalled();
    expect(
      (await facade.listProblems('lesson'))[0]?.ocr?.corrected,
    ).toBeUndefined();
    await expect(save(edited)).rejects.toThrow('题面已变化');
    await expect(
      facade.generateAnswerProposal({
        ...target,
        ocrRevision: edited.ocrRevision,
      }),
    ).rejects.toThrow('题面已变化');
    expect(
      await facade.generateAnswerProposal({
        ...target,
        sessionId: proposal.sessionId,
        customPrompt: '追问',
      }),
    ).toMatchObject({ status: 'failed' });
    expect(complete).toHaveBeenCalledTimes(1);
    load.mockResolvedValue({
      cookieHeader: '',
      bearerToken: null,
      userId: 'first',
    });
    await client.sessions.headers(BrowserEnvironment.Pro);
    expect((await facade.getProblem('problem')).ocr?.corrected).toBeUndefined();
  },
);

it.each([
  'late profile',
  'anonymous session',
  'anonymous rotation',
  'round trip',
])('invalidates the prior review even on a %s', async (change) => {
  const { facade, save, load, client, submit, complete } = await setup();
  const env = BrowserEnvironment.Pro;
  const switchTo = async (userId: string | null, cookie: string) => {
    load.mockResolvedValue({
      cookieHeader: 'sessionid=' + cookie,
      bearerToken: null,
      userId,
    });
    await client.sessions.headers(env);
  };
  if (change === 'anonymous rotation') await switchTo(null, 'initial');
  await save(await facade.getProblem('problem'));
  const proposal = await facade.generateAnswerProposal(target);
  expect(proposal.status).toBe('ready');
  if (change === 'late profile') {
    const response = Promise.withResolvers<{ id: string; name: string }>();
    vi.spyOn(client, 'getUser').mockReturnValueOnce(response.promise);
    const refresh = facade.refreshUser(env);
    await switchTo('second', 'changed');
    response.resolve({ id: 'first', name: 'fixture' });
    await expect(refresh).rejects.toThrow('账号已切换');
  } else if (change === 'round trip') {
    await switchTo('second', 'changed');
    await switchTo('first', 'initial');
  } else {
    await switchTo(null, 'changed');
  }
  expect((await facade.getProblem('problem')).ocr?.corrected).toBeUndefined();
  await expect(
    facade.generateAnswerProposal({
      ...target,
      sessionId: proposal.sessionId,
      customPrompt: '追问',
    }),
  ).resolves.toMatchObject({ status: 'failed' });
  await expect(
    facade.submitAnswer({
      ...target,
      proposalId: proposal.id,
      answer: 'B',
      confirmedBy: 'user',
    }),
  ).rejects.toThrow('题面已变化');
  expect(complete).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it.each([false, true])(
  'rechecks identity after loading model credentials (headers refreshed=%s)',
  async (refresh) => {
    const { facade, save, load, client, complete } = await setup();
    await save();
    const read = runtime.secretStore.get.bind(runtime.secretStore);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(runtime.secretStore, 'get').mockImplementationOnce(async (key) => {
      started.resolve();
      await resume.promise;
      return read(key);
    });
    const result = facade.generateAnswerProposal(target);
    await started.promise;
    try {
      load.mockResolvedValue({
        cookieHeader: 'sessionid=other',
        bearerToken: null,
        userId: 'second',
      });
      if (refresh) await client.sessions.headers(BrowserEnvironment.Pro);
    } finally {
      resume.resolve();
    }
    await expect(result).resolves.toMatchObject({ status: 'failed' });
    expect(complete).not.toHaveBeenCalled();
  },
);

it.each([
  { id: 'second' },
  { providerId: 'second' },
  { baseUrl: 'https://other.invalid/v1' },
])(
  'blocks reviewed text if the service changes during an owner check (%j)',
  async (change) => {
    const { facade, save, complete } = await setup();
    await save();
    const settings = await runtime.dataStore.getSettings();
    const refresh = runtime.problemOcr.refreshOwner.bind(runtime.problemOcr);
    const owner = vi.spyOn(runtime.problemOcr, 'refreshOwner');
    for (const stage of ['initial', 'final']) {
      if (stage === 'final') owner.mockImplementationOnce(refresh);
      owner.mockImplementationOnce(async (problem) => {
        await refresh(problem);
        const next = { ...settings.aiProfiles[0]!, ...change };
        await runtime.dataStore.updateSettings({
          activeAiProfileId: next.id,
          aiProfiles: [next],
        });
      });
      const result = await facade.generateAnswerProposal({
        ...target,
        sessionId: stage,
      });
      expect(complete).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: 'failed',
        failureReason: expect.stringContaining('AI 服务已切换'),
      });
      await runtime.dataStore.updateSettings({
        activeAiProfileId: settings.activeAiProfileId,
        aiProfiles: settings.aiProfiles,
      });
    }
  },
);

it('does not dispatch an older retry after a slow owner check', async () => {
  const { facade, save, complete } = await setup();
  await save();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(runtime.problemOcr, 'refreshOwner').mockImplementationOnce(
    async () => {
      started.resolve();
      await resume.promise;
    },
  );
  const request = { ...target, sessionId: 'retries', retry: true };
  const older = facade.generateAnswerProposal(request);
  await started.promise;
  try {
    await expect(facade.generateAnswerProposal(request)).resolves.toMatchObject(
      { status: 'ready' },
    );
  } finally {
    resume.resolve();
  }
  await expect(older).resolves.toMatchObject({ status: 'failed' });
  expect(complete).toHaveBeenCalledTimes(1);
});

it.each(['list', 'get', 'analyze', 'edit'])(
  'observes a cookie switch before %s without waiting for a classroom request',
  async (action) => {
    const { save, complete, facade, load, submit } = await setup();
    const edited = await save();
    load.mockResolvedValue({
      cookieHeader: 'sessionid=changed',
      bearerToken: null,
      userId: null,
    });
    if (action === 'list')
      expect(
        (await facade.listProblems('lesson'))[0]?.ocr?.corrected,
      ).toBeUndefined();
    if (action === 'get')
      expect(
        (await facade.getProblem('problem')).ocr?.corrected,
      ).toBeUndefined();
    if (action === 'edit')
      await expect(save(edited)).rejects.toThrow('题面已变化');
    if (action === 'analyze')
      await expect(
        facade.generateAnswerProposal({
          ...target,
          ocrRevision: edited.ocrRevision,
        }),
      ).rejects.toThrow('题面已变化');
    expect(complete).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it.each(['second', null])(
  'uses the current user on the first new submission after switching to %s',
  async (userId) => {
    const { save, facade, load, client, submit } = await setup();
    await save();
    load.mockResolvedValue({
      cookieHeader: 'sessionid=changed',
      bearerToken: null,
      userId,
    });
    const [problem] = await facade.listProblems('lesson');
    expect(problem?.ocr?.corrected).toBeUndefined();
    expect(client.sessions.userId(BrowserEnvironment.Pro)).toBe(userId);
    await save(problem);
    const proposal = await facade.generateAnswerProposal(target);
    expect(proposal.status).toBe('ready');
    await expect(
      facade.submitAnswer({
        ...target,
        proposalId: proposal.id,
        answer: 'B',
        confirmedBy: 'user',
      }),
    ).resolves.toMatchObject({ status: 'submitted' });
    expect(submit).toHaveBeenCalledTimes(1);
  },
);

it('discards a late response when only the cookie source has changed', async () => {
  const { save, facade, load, complete } = await setup();
  await save();
  complete.mockImplementationOnce(async () => {
    load.mockResolvedValue({
      cookieHeader: 'sessionid=changed',
      bearerToken: null,
      userId: null,
    });
    return '{"answer":"B"}';
  });
  await expect(facade.generateAnswerProposal(target)).resolves.toMatchObject({
    status: 'failed',
  });
  expect(complete).toHaveBeenCalledTimes(1);
});
