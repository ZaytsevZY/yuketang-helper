import type { BackendRuntime } from '@ykt/backend';
import {
  isBrowserEnvironment,
  parseLessonPage,
  type BrowserEnvironment,
  type BrowserState,
} from '@ykt/contracts';

export async function retryLessonOcr(
  input: { environment: unknown; lessonId: unknown; problemIds: unknown },
  runtime: {
    facade: Pick<BackendRuntime['facade'], 'listProblems'>;
    problemOcr: Pick<BackendRuntime['problemOcr'], 'retryFailures'>;
  },
  browserState: () => Pick<BrowserState, 'url' | 'environment'>,
  collectionEnvironment: (id: string) => BrowserEnvironment | undefined,
): Promise<number> {
  const { environment, lessonId, problemIds } = input;
  if (
    !isBrowserEnvironment(environment) ||
    typeof lessonId !== 'string' ||
    !lessonId ||
    !Array.isArray(problemIds) ||
    !problemIds.length ||
    !problemIds.every((id) => typeof id === 'string' && id.trim())
  )
    throw new Error('无效的 OCR 重试请求。');
  const confirmed = new Set<string>(problemIds);
  const assertCurrent = () => {
    const state = browserState();
    const page = parseLessonPage(state.url);
    if (
      state.environment !== environment ||
      page?.environment !== environment ||
      page.lessonId !== lessonId ||
      collectionEnvironment(lessonId) !== environment
    )
      throw new Error('请先打开并连接当前课堂。');
  };
  assertCurrent();
  const problems = await runtime.facade.listProblems(lessonId);
  assertCurrent();
  return runtime.problemOcr.retryFailures(
    problems.filter(
      (problem) =>
        problem.lessonId === lessonId &&
        problem.ocr?.status === 'failed' &&
        confirmed.delete(problem.id),
    ),
    assertCurrent,
  );
}
