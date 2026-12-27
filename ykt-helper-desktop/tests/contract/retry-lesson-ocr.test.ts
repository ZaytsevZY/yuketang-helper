import { expect, it, vi } from 'vitest';
import type { BrowserEnvironment, ProblemContext } from '@ykt/contracts';
import { retryLessonOcr } from '../../apps/desktop/main/retry-lesson-ocr.js';

function fixture() {
  const environment = 'standard';
  const input = { environment, lessonId: '111', problemIds: ['A', 'D', 'A'] };
  const browser = {
    environment: environment as BrowserEnvironment,
    url: 'https://www.yuketang.cn/lesson/fullscreen/v3/111',
  };
  const problems = ['A', 'B', 'C', 'D', 'A'].map(
    (id) =>
      ({
        id,
        lessonId: '111',
        ocr: { status: id === 'D' ? 'ready' : 'failed' },
      }) as ProblemContext,
  );
  const listProblems = vi.fn(async () => problems);
  const retryFailures = vi.fn(
    async (items: readonly ProblemContext[]) => items.length,
  );
  const retry = (problemIds: unknown = input.problemIds) =>
    retryLessonOcr(
      { ...input, problemIds },
      { facade: { listProblems }, problemOcr: { retryFailures } },
      () => browser,
      () => 'standard',
    );
  return { input, browser, problems, listProblems, retryFailures, retry };
}

it('only retries confirmed questions that are still failing, once per ID', async () => {
  const f = fixture();
  const pending = f.retry();
  f.input.problemIds.push('B', 'C');
  expect(await pending).toBe(1);
  expect(f.retryFailures.mock.calls[0]?.[0]).toEqual([f.problems[0]]);
});

it('rejects invalid retry scopes before querying the classroom', async () => {
  const f = fixture();
  for (const ids of [null, 'A', [], ['A', 1], ['A', ' ']]) {
    await expect(f.retry(ids)).rejects.toThrow('无效');
  }
  expect(f.listProblems).not.toHaveBeenCalled();
  expect(f.retryFailures).not.toHaveBeenCalled();
});

it.each(['before', 'during'])(
  'blocks switching lessons %s the read',
  async (when) => {
    const f = fixture();
    const changeLesson = () => {
      f.browser.url = f.browser.url.replace('111', '222');
    };
    if (when === 'before') changeLesson();
    const pending = f.retry();
    if (when === 'during') changeLesson();
    await expect(pending).rejects.toThrow('当前课堂');
    expect(f.retryFailures).not.toHaveBeenCalled();
  },
);
