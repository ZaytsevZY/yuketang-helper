import {
  BrowserEnvironment,
  ErrorCode,
  ProblemType,
  type ClassroomNotice,
} from '@ykt/contracts';
import { BrowserLessonCollector, YuketangActiveClient } from '@ykt/routing';
import { describe, expect, it, vi } from 'vitest';

import { createBackendRuntime } from './runtime.js';

function simulation() {
  const offline = vi.fn(async () => {
    throw new Error('Unexpected credential or transport access');
  });
  const client = new YuketangActiveClient({
    credentials: { load: offline },
    transport: { request: offline },
    browserCollector: new BrowserLessonCollector(),
  });
  const submit = vi.spyOn(client, 'submit').mockResolvedValue(undefined);
  const notices: ClassroomNotice[] = [];
  const runtime = createBackendRuntime({
    activeClient: client,
    onClassroomNotice: (notice) => notices.push(notice),
  });
  return { client, submit, offline, notices, runtime, facade: runtime.facade };
}

describe('classroom simulation isolation', () => {
  it('validates and records answers and retries locally only for published questions', async () => {
    const { facade, submit, offline } = simulation();
    const problemId = 'simulation-problem-object';
    const input = { problemId, answer: ' b ' };
    await facade.runClassroomSimulation('reset');
    await expect(facade.submitAnswer(input)).rejects.toMatchObject({
      code: ErrorCode.Conflict,
    });
    await facade.runClassroomSimulation('publish-problem-object');
    await expect(
      facade.submitAnswer({ problemId, answer: 'C' }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidArgument });
    expect(await facade.submitAnswer(input)).toMatchObject({
      problemId,
      status: 'submitted',
      route: 'answer',
    });
    expect(await facade.getProblem(problemId)).toMatchObject({
      status: 'answered',
      result: ['B'],
    });
    expect(
      await facade.submitAnswer({ problemId, answer: 'A', forceRetry: true }),
    ).toMatchObject({ route: 'retry' });
    await facade.runClassroomSimulation('finish-lesson');
    await expect(facade.submitAnswer(input)).rejects.toMatchObject({
      code: ErrorCode.Conflict,
    });
    expect((await facade.getProblem(problemId)).result).toEqual(['A']);
    expect(submit).not.toHaveBeenCalled();
    expect(offline).not.toHaveBeenCalled();
  });

  it('clears answers, deadlines and notice history even when a publish overlaps reset', async () => {
    const { facade, notices, runtime } = simulation();
    const { lessonId } =
      await facade.runClassroomSimulation('publish-courseware');
    await facade.runClassroomSimulation('publish-problem-scalar');
    await facade.submitAnswer({
      problemId: 'simulation-problem-scalar',
      answer: 'B',
    });
    await Promise.all([
      facade.runClassroomSimulation('publish-problem-object'),
      facade.runClassroomSimulation('reset'),
    ]);
    expect(await facade.getClassroomSimulation()).toMatchObject({
      currentSlide: 1,
      publishedProblemIds: [],
    });
    const questions = await facade.listProblems(lessonId);
    expect(questions).toHaveLength(2);
    for (const question of questions) {
      expect(question).toMatchObject({
        status: 'locked',
        result: null,
        deadlineAt: null,
        unlockedAt: null,
      });
    }
    await facade.runClassroomSimulation('publish-courseware');
    await facade.runClassroomSimulation('publish-courseware');
    await facade.runClassroomSimulation('publish-problem-object');
    expect(notices.map((n) => n.kind)).toEqual([
      'courseware-publish',
      'problem-start',
      'problem-start',
      'courseware-publish',
      'problem-start',
    ]);
    expect(notices[0]!.dedupeKey).not.toBe(notices[3]!.dedupeKey);
    expect(notices[2]!.dedupeKey).not.toBe(notices[4]!.dedupeKey);
    expect((await runtime.dataStore.exportData()).documents).toEqual([]);
  });

  it('does not reconnect a finished simulation as an archived online lesson', async () => {
    const { client, facade, offline } = simulation();
    const connect = vi.spyOn(client, 'connectLesson');
    const close = vi.spyOn(client, 'closeLesson');
    await facade.runClassroomSimulation('reset');
    const { lessonId } = await facade.runClassroomSimulation('finish-lesson');
    await expect(
      facade.connectLesson(BrowserEnvironment.Standard, lessonId),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidArgument });
    expect(close).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(offline).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'rejects an unscoped ID shared with a real lesson (simulation first=%s)',
    async (first) => {
      const { runtime, facade, submit, offline } = simulation();
      const publish = () =>
        facade.runClassroomSimulation('publish-problem-object');
      if (first) await publish();
      const problemId = 'simulation-problem-object';
      const real = runtime.lessons.upsertLesson({
        id: 'real',
        status: 'active',
        title: 'Fixture',
      });
      real.upsertProblem({
        id: problemId,
        lessonId: 'real',
        presentationId: 'deck',
        slideId: 'slide',
        prompt: 'Fixture',
        type: ProblemType.SingleChoice,
        options: ['A', 'B'],
        blanks: [],
        result: null,
      });
      real.unlockProblem(problemId, 'deck', 'slide', 1, null, 1);
      if (!first) await publish();
      await expect(
        facade.submitAnswer({ problemId, answer: 'A' }),
      ).rejects.toMatchObject({ code: ErrorCode.Conflict });
      for (const id of [
        'real',
        (await facade.getClassroomSimulation()).lessonId,
      ]) {
        const problem = (await facade.listProblems(id)).find(
          (p) => p.id === problemId,
        );
        expect(problem?.result).toBeNull();
      }
      expect(submit).not.toHaveBeenCalled();
      expect(offline).not.toHaveBeenCalled();
    },
  );

  it('rejects a delayed submission even after the same problem is republished', async () => {
    const { facade, runtime, submit } = simulation();
    const problemId = 'simulation-problem-object';
    await facade.runClassroomSimulation('publish-problem-object');
    const settings = await runtime.dataStore.getSettings();
    const pending = Promise.withResolvers<typeof settings>();
    vi.spyOn(runtime.dataStore, 'getSettings').mockReturnValueOnce(
      pending.promise,
    );
    const late = facade.submitAnswer({ problemId, answer: 'A' });
    await facade.runClassroomSimulation('reset');
    await facade.runClassroomSimulation('publish-problem-object');
    pending.resolve(settings);
    await expect(late).rejects.toMatchObject({ code: ErrorCode.Conflict });
    expect((await facade.getProblem(problemId)).result).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps a connected lesson and its submission path intact across a reset', async () => {
    const { facade, client, submit, runtime } = simulation();
    vi.spyOn(client, 'listLessons').mockResolvedValue([
      {
        id: '7',
        title: 'Lesson',
        status: 'active',
        classroomId: null,
        presentationId: null,
      },
    ]);
    await facade.refreshLessons('standard');
    await facade.connectLesson('standard', '7');
    await facade.runClassroomSimulation('reset');
    const problem = await facade.getProblem('simulation-problem-object');
    const session = runtime.lessons.getSession('7')!;
    session.upsertProblem({ ...problem, lessonId: '7', id: '11' });
    session.unlockProblem(
      '11',
      problem.presentationId,
      problem.slideId,
      Date.now(),
      null,
      Date.now(),
    );
    await facade.submitAnswer({ problemId: '11', answer: 'B' });
    await facade.runClassroomSimulation('reset');
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      'standard',
      '7',
      expect.anything(),
    );
    expect(await facade.getProblem('11')).toMatchObject({
      result: ['B'],
      status: 'answered',
    });
    expect(await facade.listLessons()).toEqual([session.lesson]);
  });
});
