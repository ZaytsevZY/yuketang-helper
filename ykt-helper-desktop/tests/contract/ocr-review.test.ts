// @vitest-environment jsdom
import { createApp, effectScope, nextTick, reactive } from 'vue';
import type * as Vue from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DefaultAppSettings,
  ProblemType,
  type ProblemContext,
} from '@ykt/contracts';
import AssistantPanel from '../../apps/desktop/renderer/src/components/AssistantPanel.vue';
import OcrEditor from '../../apps/desktop/renderer/src/components/OcrEditor.vue';

vi.mock('vue', async (load) => ({
  ...(await load<typeof Vue>()),
  onMounted: vi.fn(),
  onUnmounted: vi.fn(),
  useSSRContext: () => ({ modules: new Set() }),
}));

const question: ProblemContext = {
  id: 'p',
  lessonId: 'l',
  presentationId: 'deck',
  slideId: 's',
  type: ProblemType.SingleChoice,
  prompt: 'original',
  options: ['one', 'two'],
  blanks: [],
  result: null,
  status: 'available',
  unlockedAt: 1,
  deadlineAt: null,
  ocrRevision: 'before',
};
const edited = {
  ...question,
  ocrRevision: 'after',
  ocr: {
    status: 'ready' as const,
    corrected: true,
    text: 'manual',
    message: '',
    prompt: 'manual',
    options: [
      { key: 'B', text: 'second' },
      { key: 'A', text: 'first' },
    ],
  },
};
const scope = new Set<ReturnType<typeof effectScope>>();
afterEach(() => {
  for (const s of scope) s.stop();
  scope.clear();
  vi.unstubAllGlobals();
});

it('zooms, previews math safely and sends fixed keys rather than binding by OCR order', async () => {
  const save = vi.fn(async () => {});
  const host = document.createElement('div');
  const app = createApp(OcrEditor, {
    problem: { ...edited, options: [] },
    image: 'data:image/png;base64,Zg==',
    save,
  });
  app.mount(host);
  try {
    const button = (text: string) =>
      [...host.querySelectorAll('button')]
        .find((el) => el.textContent?.includes(text))!
        .click();
    button('核对原图');
    await nextTick();
    button('增加选项');
    await nextTick();
    expect(host.querySelectorAll('textarea')).toHaveLength(4);
    button('删除末项');
    await nextTick();
    const range = host.querySelector('input')!;
    range.value = '400';
    range.dispatchEvent(new Event('input'));
    const [prompt, a, b] = host.querySelectorAll('textarea');
    expect([a!.value, b!.value]).toEqual(['first', 'second']);
    prompt!.value = '<script>alert(1)</script> $x^2$';
    prompt!.dispatchEvent(new Event('input'));
    b!.value = 'changed';
    b!.dispatchEvent(new Event('input'));
    await nextTick();
    expect(host.querySelector('img')!.style.width).toBe('400%');
    const frame = host.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.srcdoc).toContain('&lt;script&gt;');
    await vi.waitFor(() => expect(frame.srcdoc).toContain('class="katex"'));
    button('保存修订');
    await vi.waitFor(() => expect(host.querySelector('textarea')).toBeNull());
    expect(save).toHaveBeenCalledWith({
      lessonId: 'l',
      problemId: 'p',
      revision: 'after',
      correction: {
        prompt: prompt!.value,
        options: [
          { key: 'A', text: 'first' },
          { key: 'B', text: 'changed' },
        ],
      },
    });
    expect(edited.ocr.options[0]!.text).toBe('second');
    button('核对原图');
    await nextTick();
    button('恢复原题面');
    expect(save).toHaveBeenLastCalledWith({
      lessonId: 'l',
      problemId: 'p',
      revision: 'after',
      correction: null,
    });
  } finally {
    app.unmount();
  }
});

async function setup(managed = false) {
  const answer = {
    id: 'old',
    status: 'ready',
    problemId: 'p',
    ocrRevision: 'before',
    answer: ['A'],
  };
  const api = {
    generateAnswerProposal: vi.fn(async () => answer),
    editProblemOcr: vi.fn(async () => edited),
    listProblems: vi.fn(async () => [question]),
    submitAnswer: vi.fn(),
  };
  vi.stubGlobal('window', { yuketang: api });
  const s = effectScope();
  scope.add(s);
  const panel = s.run(() =>
    (AssistantPanel as any).setup(
      reactive({ page: 'problems', environment: 'pro' }),
      { expose: vi.fn(), emit: vi.fn() },
    ),
  );
  panel.applySettings({
    ...DefaultAppSettings,
    llmAutoGenerate: true,
    llmManagedSubmit: managed,
    notifyProblems: false,
  });
  panel.selectedLessonId.value = 'l';
  panel.problems.value = [question];
  panel.selectedProblemId.value = 'p';
  await nextTick();
  const save = () =>
    panel.saveOcr({
      lessonId: 'l',
      problemId: 'p',
      revision: 'before',
      correction: edited.ocr,
    });
  return { panel, api, save, answer };
}
it('clears adopted advice on save and leaves a hand-written answer intact', async () => {
  const { panel, api, save } = await setup();
  await panel.analyzeProblem(true);
  expect(panel.answerDraft.value).toBe('A');
  await save();
  expect(panel.currentAiSession.value).toBeUndefined();
  expect(panel.appliedProposalId.value).toBe('');
  expect(panel.answerDraft.value).toBe('');
  panel.answerDraft.value = 'B';
  panel.problems.value = [question];
  await nextTick();
  expect(panel.answerDraft.value).toBe('B');
  expect(api.submitAnswer).not.toHaveBeenCalled();
});
it.each([true, false])(
  'settles an interrupted session on return to the lesson (automatic=%s)',
  async (automatic) => {
    const { panel, api, answer } = await setup(true);
    const deferred = Promise.withResolvers<typeof answer>();
    api.generateAnswerProposal.mockReturnValueOnce(deferred.promise);
    const pending = panel.analyzeProblem(automatic);
    panel.selectedLessonId.value = 'other';
    await nextTick();
    deferred.resolve(answer);
    await pending;
    panel.selectedLessonId.value = 'l';
    panel.problems.value = [question];
    panel.selectedProblemId.value = 'p';
    await nextTick();
    expect(panel.aiRequestPending.value).toBe(false);
    expect(panel.currentAiSession.value.messages.at(-1)).toMatchObject({
      status: 'failed',
    });
    expect(panel.answerDraft.value).toBe('');
    expect(api.submitAnswer).not.toHaveBeenCalled();
  },
);
it('drops old advice even when the deck arrives after the problem', async () => {
  const { panel } = await setup();
  const decks = [
    {
      id: 'deck',
      lessonId: 'l',
      slides: [{ id: 's', imageUrl: 'https://example.invalid/q.png' }],
    },
  ];
  panel.presentations.value = decks;
  await nextTick();
  await panel.analyzeProblem(false);
  expect(panel.currentAiSession.value.messages.at(-1).proposal.id).toBe('old');
  panel.problems.value = [];
  panel.presentations.value = [];
  panel.problems.value = [edited];
  panel.presentations.value = decks;
  await nextTick();
  expect(panel.currentAiSession.value).toBeUndefined();
});
it.each([false, true])(
  'blocks late replies after editing in this or another panel (managed=%s)',
  async (managed) => {
    const { panel, api, save, answer } = await setup(managed);
    const deferred = Promise.withResolvers<typeof answer>();
    api.generateAnswerProposal.mockReturnValueOnce(deferred.promise);
    const pending = panel.analyzeProblem(true);
    if (managed) await save();
    else api.listProblems.mockResolvedValueOnce([edited]);
    deferred.resolve(answer);
    await pending;
    expect(panel.answerDraft.value).toBe('');
    expect(api.submitAnswer).not.toHaveBeenCalled();
  },
);
