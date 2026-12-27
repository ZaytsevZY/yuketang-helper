// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref, type App } from 'vue';
import {
  BrowserEnvironment,
  DefaultAppSettings,
  ProblemType,
  type ClassroomNotice,
  type DesktopApi,
  type Lesson,
  type ProblemContext,
} from '@ykt/contracts';
import {
  remainingTime,
  summarizeClassroom,
} from '../../apps/desktop/renderer/src/classroom-overview';
import AssistantPanel from '../../apps/desktop/renderer/src/components/AssistantPanel.vue';

const lesson: Lesson = { id: 'lesson', title: 'Class', status: 'active' };
const now = 1_800_000_000_000;
function problem(
  id: string,
  end: number | null,
  status: ProblemContext['status'] = 'available',
): ProblemContext {
  return {
    id,
    lessonId: lesson.id,
    presentationId: 'deck',
    slideId: 'page',
    type: ProblemType.SingleChoice,
    prompt: 'Question',
    options: ['One', 'Two'],
    blanks: [],
    result: null,
    status,
    unlockedAt: null,
    deadlineAt: end,
  };
}

describe('classroom overview', () => {
  it('keeps classroom order for ties and separates unanswered, locked, answered and expired questions', () => {
    const input = [
      problem('unknown', null),
      problem('later', now + 9000),
      { ...problem('first', now + 500), lessonId: 'other' },
      problem('first', now + 500),
      problem('second', now + 500),
      problem('closed', now + 9000, 'expired'),
      problem('due', now),
      problem('done', now - 500, 'answered'),
      problem('not open', now - 500, 'locked'),
    ];
    const { counts, total, pending } = summarizeClassroom(lesson, input, now);
    expect(total).toBe(8);
    expect(counts).toEqual({
      available: 4,
      locked: 1,
      answered: 1,
      expired: 2,
    });
    expect(pending.map((p) => [p.index, p.problem.id])).toEqual([
      [3, 'first'],
      [4, 'second'],
      [2, 'later'],
      [1, 'unknown'],
    ]);
    expect(input[0]?.id).toBe('unknown');
    expect(input[6]?.status).toBe('available');
    expect(
      summarizeClassroom({ ...lesson, status: 'ended' }, input, now).pending,
    ).toEqual([]);
  });

  it.each([
    [null, '时限未知'],
    [NaN, '时限未知'],
    [now, '已截止'],
    [now + 1, '00:01'],
    [now + 60000, '01:00'],
    [now + 3661000, '01:01:01'],
  ] as const)(
    'formats %s without showing zero before the deadline',
    (deadline, label) => {
      expect(remainingTime(deadline, now)).toBe(label);
    },
  );

  let app: App | undefined;
  const original = window.yuketang;
  afterEach(() => {
    app?.unmount();
    window.yuketang = original;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  async function mountPanel() {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubGlobal('BroadcastChannel', undefined);
    const listProblems = vi.fn(async (id: string) =>
      id === lesson.id
        ? [
            problem('late', now + 61_000),
            problem('soon', now + 1_000),
            problem('shared', null, 'answered'),
          ]
        : [{ ...problem('shared', null), lessonId: id }],
    );
    const submitAnswer = vi.fn();
    const selectPage = vi.fn();
    let notify: (notice: ClassroomNotice) => void;
    window.yuketang = {
      onNetworkEntryAdded: () => () => {},
      onClassroomNotice: (fn: typeof notify) => {
        notify = fn;
        return () => {};
      },
      onLessonCollectionStatusChanged: () => () => {},
      getSettings: async () => ({
        ...DefaultAppSettings,
        autoJoinEnabled: false,
      }),
      listAiProfiles: async () => [],
      getUser: async () => null,
      listLessons: async () => [lesson, { ...lesson, id: 'next' }],
      getNetworkSnapshot: async () => ({ entries: [] }),
      listProblems,
      listPresentations: async () => [],
      getLessonCollectionStatus: async () => null,
      submitAnswer,
    } as unknown as DesktopApi;
    const host = document.createElement('div');
    const page = ref<'classroom' | 'problems'>('classroom');
    app = createApp({
      render: () =>
        h(AssistantPanel, {
          page: page.value,
          environment: BrowserEnvironment.Pro,
          collapsed: false,
          automationOwner: false,
          runtime: undefined,
          browserUrl: undefined,
          onSelectPage: selectPage,
        }),
    });
    app.mount(host);
    await vi.advanceTimersByTimeAsync(0);
    await nextTick();
    const rows = () =>
      host.querySelectorAll<HTMLButtonElement>(
        '[aria-label="课堂总览"] button',
      );
    return {
      host,
      notify: notify!,
      listProblems,
      rows,
      page,
      selectPage,
      submitAnswer,
    };
  }

  it('does not inherit answered state from a different lesson with the same problem ID', async () => {
    const { host, rows, selectPage } = await mountPanel();
    const row = host.querySelectorAll<HTMLInputElement>(
      'input[name="lesson"]',
    )[1]!;
    row.checked = true;
    row.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain('时限未知');
    rows()[0]!.click();
    expect(selectPage).toHaveBeenCalledWith(
      'problems',
      expect.objectContaining({ lessonId: 'next', problemId: 'shared' }),
    );
  });

  it('updates from the existing clock and routes to the chosen problem without submitting or polling', async () => {
    const { host, notify, listProblems, rows, page, selectPage, submitAnswer } =
      await mountPanel();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]?.textContent).toContain('第 2 题');
    expect(rows()[0]?.textContent).toContain('00:01');
    rows()[0]!.click();
    expect(selectPage).toHaveBeenCalledWith('problems', {
      kind: 'problem',
      environment: BrowserEnvironment.Pro,
      lessonId: lesson.id,
      problemId: 'soon',
    });
    vi.advanceTimersByTime(1000);
    rows()[0]!.click();
    expect(selectPage).toHaveBeenCalledTimes(1);
    const reads = listProblems.mock.calls.length;
    await nextTick();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain('01:00');
    page.value = 'problems';
    await nextTick();
    expect(host.querySelector('.context-meta')?.textContent).toContain(
      '剩余 01:00',
    );
    expect(host.querySelectorAll('.problem-status')[1]?.textContent).toBe(
      '已截止',
    );
    notify({
      kind: 'lesson-finished',
      lessonId: lesson.id,
      title: '',
      detail: '',
      dedupeKey: 'finish',
      occurredAt: now + 1000,
    });
    await nextTick();
    expect(host.querySelector('.context-meta')?.textContent).toContain(
      '已截止',
    );
    page.value = 'classroom';
    await nextTick();
    expect(rows()).toHaveLength(0);
    expect(listProblems).toHaveBeenCalledTimes(reads);
    expect(submitAnswer).not.toHaveBeenCalled();
  });
});
