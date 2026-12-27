import {
  ErrorCode,
  YuketangError,
  type AnswerInput,
  type BrowserEnvironment,
  type ClassroomNotice,
  type ClassroomSimulationAction,
  type ClassroomSimulationState,
  type Lesson,
  type Presentation,
  type ProblemContext,
  type ProblemOcr,
  type SubmissionResult,
  type UserProfile,
} from '@ykt/contracts';
import {
  YuketangApiError,
  normalizeTimestamp,
  type ActiveLesson,
  type BrowserArchivedPresentationObservation,
  type YuketangActiveClient,
} from '@ykt/routing';
import type { AppDataStore } from '@ykt/storage';

import type { LessonRepository } from '../repositories/lesson-repository.js';
import {
  LessonStateMachine,
  systemClock,
  type Clock,
} from '../workflows/lesson-state-machine.js';
import {
  AnswerService,
  planSubmission,
  type SubmissionPlan,
} from './answer-service.js';
import { ProblemService } from './problem-service.js';
import { getRealtimeEvent, findEntity, firstText } from './classroom-events.js';

const simulationLessonId = 'local-classroom-simulator';
const noticeDedupeWindow = 60_000;

export function isClassroomSimulationLesson(lessonId: string): boolean {
  return lessonId === simulationLessonId;
}

export class ActiveLessonService {
  readonly #remoteLessons = new Map<string, ActiveLesson>();
  readonly #environments = new Map<string, BrowserEnvironment>();
  readonly #problems: ProblemService;
  readonly #answers = new AnswerService();
  readonly #stopArchivedCollection: () => void;
  readonly #noticeTimes = new Map<string, number>();
  readonly #pendingUnlocks = new Map<
    string,
    Map<string, Record<string, unknown>>
  >();
  readonly #pendingPublishes = new Map<string, Record<string, unknown>[]>();
  readonly #submitting = new Set<string>();
  readonly #connectedLessons = new Map<BrowserEnvironment, string>();
  #simulation: ClassroomSimulationState = {
    lessonId: simulationLessonId,
    status: 'upcoming',
    currentSlide: 1,
    publishedProblemIds: [],
    lastEvent: '尚未启动',
  };
  readonly #simulationNoticeTimes = new Map<string, number>();
  #simulationQueue: Promise<unknown> = Promise.resolve();
  #simulationRound = 0;

  constructor(
    private readonly client: YuketangActiveClient,
    private readonly repository: LessonRepository,
    private readonly storage: AppDataStore,
    private readonly clock: Clock = systemClock,
    private readonly onNotice: (notice: ClassroomNotice) => void = () => {},
    private readonly onPresentation: (
      presentation: Presentation,
    ) => void = () => {},
    private readonly getOcr?: (
      problem: ProblemContext,
    ) => ProblemOcr | undefined,
  ) {
    this.#problems = new ProblemService(
      repository,
      clock,
      this.#answers,
      getOcr,
    );
    this.#stopArchivedCollection = this.client.onArchivedPresentation(
      (observation) => this.applyArchivedPresentation(observation),
    );
  }

  async refreshUser(environment: BrowserEnvironment): Promise<UserProfile> {
    const activeUser = await this.client.getUser(environment);
    const user: UserProfile = {
      environment,
      id: activeUser.id,
      name: activeUser.name,
      updatedAt: new Date(this.clock.now()).toISOString(),
    };
    await this.storage.saveUser(user);
    return user;
  }

  async refreshLessons(
    environment: BrowserEnvironment,
    archivedLessonId?: string,
  ): Promise<readonly Lesson[]> {
    if (archivedLessonId)
      await this.client.collectArchivedReport(environment, archivedLessonId);
    const lessons = await this.client.listLessons(environment);
    for (const lesson of lessons) {
      this.#remoteLessons.set(lesson.id, lesson);
      this.#environments.set(lesson.id, environment);
      this.repository.upsertLesson({
        id: lesson.id,
        title: lesson.title,
        status: lesson.status,
      });
    }
    return this.repository
      .listLessons()
      .filter(
        (lesson) =>
          !isClassroomSimulationLesson(lesson.id) &&
          this.#environments.get(lesson.id) === environment,
      );
  }

  async connectLesson(
    environment: BrowserEnvironment,
    lessonId: string,
  ): Promise<BrowserEnvironment> {
    if (isClassroomSimulationLesson(lessonId)) {
      throw new YuketangError({
        code: ErrorCode.InvalidArgument,
        message: '模拟课堂不能作为线上课堂连接。',
      });
    }
    const remote =
      this.#remoteLessons.get(lessonId) ??
      this.archivedLessonForBrowserCollection(lessonId);
    if (!remote) {
      throw new YuketangError({
        code: ErrorCode.NotFound,
        message: `Lesson ${lessonId} was not found in the active list.`,
      });
    }
    const knownEnvironment = this.#environments.get(lessonId);
    const connectedEnvironment = knownEnvironment ?? environment;
    this.repository.upsertLesson({
      id: remote.id,
      title: remote.title,
      status: remote.status,
    });
    if (!this.client.usesBrowserCollection) {
      await this.client.checkin(
        connectedEnvironment,
        lessonId,
        remote.classroomId ?? undefined,
      );
    }
    if (!this.client.usesBrowserCollection && remote.presentationId) {
      const presentation = await this.client.fetchPresentation(
        connectedEnvironment,
        lessonId,
        remote.presentationId,
      );
      await this.applyPresentation(
        connectedEnvironment,
        lessonId,
        presentation,
      );
    }
    this.#environments.set(lessonId, connectedEnvironment);
    const previousLessonId = this.#connectedLessons.get(connectedEnvironment);
    if (previousLessonId && previousLessonId !== lessonId) {
      this.client.closeLesson(previousLessonId);
      await this.storage.appendLog({
        level: 'info',
        scope: 'lesson',
        message: '已切换官方课堂采集器。',
        details: {
          environment: connectedEnvironment,
          previousLessonId,
          lessonId,
        },
      });
    }
    this.client.connectLesson(
      connectedEnvironment,
      lessonId,
      (message) => this.handleMessage(lessonId, message),
      remote.presentationId,
    );
    this.#connectedLessons.set(connectedEnvironment, lessonId);
    return connectedEnvironment;
  }

  private archivedLessonForBrowserCollection(
    lessonId: string,
  ): ActiveLesson | null {
    if (!this.client.usesBrowserCollection) return null;
    const lesson = this.repository.getSession(lessonId)?.lesson;
    if (lesson?.status !== 'ended') return null;
    return { ...lesson, classroomId: null, presentationId: null };
  }

  async submitAnswer(input: AnswerInput): Promise<SubmissionResult> {
    const problem = this.#problems.getProblem(input.problemId);
    const validation = this.#problems.validateAnswer(input);
    if (!validation.valid || !validation.normalizedAnswer) {
      throw new YuketangError({
        code: ErrorCode.InvalidArgument,
        message: validation.issues.join('; '),
      });
    }
    this.assertSimulationTarget(input, problem.lessonId);
    // Simulated answers use the same validation and routing, but never a client.
    if (isClassroomSimulationLesson(problem.lessonId)) {
      const session = this.repository.getSession(problem.lessonId);
      if (
        session?.lesson.status !== 'active' ||
        this.#simulation.status !== 'active' ||
        problem.status === 'locked'
      ) {
        throw new YuketangError({
          code: ErrorCode.Conflict,
          message: '模拟课堂未进行或题目尚未发布。',
        });
      }
      const now = this.clock.now();
      const { route } = planSubmission({
        problem,
        answer: validation.normalizedAnswer,
        now,
        startTime: problem.unlockedAt,
        endTime: problem.deadlineAt,
        forceRetry: input.forceRetry === true || problem.status === 'expired',
      });
      session.answerProblem(problem.id, validation.normalizedAnswer);
      return {
        problemId: problem.id,
        status: 'submitted',
        route,
        submittedAt: new Date(now).toISOString(),
      };
    }
    const environment = this.#environments.get(problem.lessonId);
    if (!environment) {
      throw new YuketangError({
        code: ErrorCode.NotAuthenticated,
        message: 'Lesson is not connected.',
      });
    }
    const { lessonId, id } = problem;
    const session = this.repository.getSession(lessonId);
    if (!session) throw new Error('课堂已切换，请刷新后重试。');
    const key = JSON.stringify([lessonId, id]);
    if (this.#submitting.has(key))
      throw new Error('该题正在提交，请等待结果。');

    const answer = validation.normalizedAnswer;
    const userId = this.client.sessions.userId(environment);
    const sameUser = () =>
      userId === null || this.client.sessions.userId(environment) === userId;
    const connected = this.#connectedLessons.get(environment);
    const ended = session.lesson.status === 'ended';
    // Only timing may change without invalidating the user's current answer.
    const source = (p: ProblemContext) => {
      const deck = session.presentations.get(p.presentationId);
      const page = deck?.slides.find((slide) => slide.id === p.slideId);
      return JSON.stringify([
        p.lessonId,
        p.presentationId,
        p.slideId,
        p.type,
        p.prompt,
        p.options,
        p.blanks,
        p.optionMappingIssue,
        !!deck,
        !!page,
        page?.problem?.id,
        page?.imageUrl,
      ]);
    };
    const original = source(problem);
    const previousResult = JSON.stringify(problem.result);
    const recognizedSource = (ocr?: ProblemOcr) =>
      ocr?.status === 'ready'
        ? JSON.stringify([ocr.text, ocr.prompt, ocr.options])
        : undefined;
    const recognized = recognizedSource(problem.ocr);
    const prepare = () => {
      if (
        !sameUser() ||
        this.repository.getSession(lessonId) !== session ||
        this.#environments.get(lessonId) !== environment ||
        this.#connectedLessons.get(environment) !== connected ||
        (!ended && session.lesson.status === 'ended')
      )
        throw new Error('课堂已结束、已切换或账号已变化，请刷新后核对。');
      const now = this.clock.now();
      const latest = session.getProblemContext(id, now);
      if (!latest || source(latest) !== original)
        throw new Error('题面已变化，请重新核对答案。');
      if (
        JSON.stringify(latest.result) !== previousResult ||
        (latest.status === 'answered' && problem.status !== 'answered') ||
        (latest.status === 'locked' && problem.status !== 'locked')
      )
        throw new Error('题目作答状态已变化，请刷新后核对。');
      // OCR can finish during credential loading and invalidate a managed answer.
      if (input.confirmedBy === 'agent') {
        const ocr = this.getOcr?.(latest) ?? latest.ocr;
        if (ocr?.status === 'ready' && ocr.optionMappingIssue)
          throw new Error(ocr.optionMappingIssue);
        if (recognized !== undefined && recognizedSource(ocr) !== recognized)
          throw new Error('OCR 题面已变化，请重新核对答案。');
      }
      return planSubmission({
        problem: latest,
        answer,
        now,
        startTime: latest.unlockedAt,
        endTime: latest.deadlineAt,
        forceRetry: input.forceRetry === true || latest.status === 'expired',
      });
    };

    this.#submitting.add(key);
    try {
      const route = await this.#submitWithTokenRefresh(
        environment,
        problem,
        prepare,
      );
      const current = session.getProblemContext(id, this.clock.now());
      if (
        current &&
        sameUser() &&
        source(current) === original &&
        this.repository.getSession(lessonId) === session &&
        this.#environments.get(lessonId) === environment &&
        JSON.stringify(current.result) === previousResult
      )
        session.answerProblem(id, answer);
      return {
        problemId: id,
        status: 'submitted',
        route,
        submittedAt: new Date(this.clock.now()).toISOString(),
      };
    } finally {
      this.#submitting.delete(key);
    }
  }

  async #submitWithTokenRefresh(
    environment: BrowserEnvironment,
    problem: ProblemContext,
    prepare: () => SubmissionPlan,
    retried = false,
  ): Promise<'answer' | 'retry'> {
    let plan = prepare();
    try {
      await this.client.submit(environment, problem.lessonId, () => {
        plan = prepare();
        return plan;
      });
      return plan.route;
    } catch (error) {
      // Only an explicit rejection can justify replaying a submission.
      if (
        retried ||
        !(error instanceof YuketangApiError) ||
        error.code !== 50004
      ) {
        throw error;
      }
      try {
        const refreshed = await this.client.checkin(
          environment,
          problem.lessonId,
          this.#remoteLessons.get(problem.lessonId)?.classroomId ?? undefined,
        );
        if (!refreshed.lessonToken) {
          throw new YuketangError({
            code: ErrorCode.NotAuthenticated,
            message: 'Unable to refresh the lesson token.',
          });
        }
      } catch (refreshError) {
        const submitError = errorMessage(error);
        const refreshErrorMessage = errorMessage(refreshError);
        throw new YuketangError({
          code: ErrorCode.NetworkError,
          message: `Answer submission failed (${submitError}); lesson token refresh failed (${refreshErrorMessage})`,
          details: {
            failurePhase: 'lesson-token-refresh',
            environment,
            lessonId: problem.lessonId,
            submitError,
            refreshError: refreshErrorMessage,
            submissionRoute: plan.route,
            refreshOperation: 'checkin',
          },
        });
      }
      // Recalculate the plan with the current time after re-checkin,
      // in case the deadline was crossed during the checkin round-trip.
      return this.#submitWithTokenRefresh(environment, problem, prepare, true);
    }
  }

  getSimulation(): ClassroomSimulationState {
    return { ...this.#simulation };
  }

  // Older callers may omit lessonId. Never let insertion order choose
  // between a simulated problem and a real one with the same ID.
  private assertSimulationTarget(
    input: { problemId: string; lessonId?: string },
    resolved: string,
  ): void {
    const simulated = this.repository
      .getSession(simulationLessonId)
      ?.problems.has(input.problemId);
    if (!simulated && input.lessonId !== simulationLessonId) return;
    const ambiguous =
      input.lessonId === undefined
        ? this.repository
            .listLessons()
            .some(
              ({ id }) =>
                id !== simulationLessonId &&
                this.repository.getSession(id)?.problems.has(input.problemId),
            )
        : input.lessonId !== resolved;
    if (ambiguous)
      throw new YuketangError({
        code: ErrorCode.Conflict,
        message: '模拟题与课堂题目无法区分，请核对所属课堂。',
      });
  }

  simulationRoundFor(input: {
    problemId: string;
    lessonId?: string;
  }): number | undefined {
    if (input.lessonId !== undefined && input.lessonId !== simulationLessonId)
      return undefined;
    const session = this.repository.getSession(simulationLessonId);
    return session?.problems.has(input.problemId)
      ? this.#simulationRound
      : undefined;
  }

  runSimulation(
    action: ClassroomSimulationAction,
  ): Promise<ClassroomSimulationState> {
    // A late notice or state update from an earlier action must not outlive reset.
    const next = this.#simulationQueue.then(() =>
      this.applySimulationAction(action),
    );
    this.#simulationQueue = next.catch(() => {});
    return next;
  }

  private async applySimulationAction(
    action: ClassroomSimulationAction,
  ): Promise<ClassroomSimulationState> {
    if (action === 'reset') {
      await this.resetSimulation();
      return this.getSimulation();
    }
    if (this.#simulation.status !== 'active') await this.resetSimulation();

    if (action === 'show-slide') {
      const nextSlide =
        this.#simulation.currentSlide === 3
          ? 1
          : this.#simulation.currentSlide + 1;
      await this.handleMessage(simulationLessonId, {
        op: 'presentationdisplay',
        presentation: 'simulation-presentation',
        slide: nextSlide,
      });
      this.#simulation = {
        ...this.#simulation,
        currentSlide: nextSlide,
        lastEvent: `教师展示第 ${nextSlide} 页（不触发发布提醒）`,
      };
    } else if (action === 'publish-courseware') {
      await this.handleMessage(simulationLessonId, {
        op: 'publishpresentation',
        presentation: {
          id: 'simulation-presentation',
          title: '本地模拟课件',
        },
      });
      this.#simulation = {
        ...this.#simulation,
        lastEvent: '教师发布课件',
      };
    } else if (
      action === 'publish-problem-object' ||
      action === 'publish-problem-scalar'
    ) {
      const scalar = action === 'publish-problem-scalar';
      const problemId = scalar
        ? 'simulation-problem-scalar'
        : 'simulation-problem-object';
      const slideId = scalar ? 'simulation-slide-3' : 'simulation-slide-2';
      await this.handleMessage(simulationLessonId, {
        op: 'unlockproblem',
        problem: scalar
          ? problemId
          : {
              problemId,
              pres: 'simulation-presentation',
              sid: slideId,
              dt: this.clock.now(),
              limit: 90,
            },
        pres: 'simulation-presentation',
        sid: slideId,
        dt: this.clock.now(),
        limit: 90,
      });
      this.#simulation = {
        ...this.#simulation,
        currentSlide: scalar ? 3 : 2,
        publishedProblemIds: [
          ...new Set([...this.#simulation.publishedProblemIds, problemId]),
        ],
        lastEvent: scalar ? '教师发布标量 ID 题目' : '教师发布对象题目',
      };
    } else if (action === 'finish-lesson') {
      await this.handleMessage(simulationLessonId, { op: 'lessonfinished' });
      this.#simulation = {
        ...this.#simulation,
        status: 'ended',
        lastEvent: '教师结束课堂',
      };
    }
    return this.getSimulation();
  }

  close(): void {
    this.#stopArchivedCollection();
    this.#pendingUnlocks.clear();
    this.#pendingPublishes.clear();
    this.#connectedLessons.clear();
    this.client.close();
  }

  private async applyArchivedPresentation(
    observation: BrowserArchivedPresentationObservation,
  ): Promise<void> {
    this.repository.upsertLesson({
      id: observation.lessonId,
      title:
        observation.lessonTitle ||
        this.repository.getSession(observation.lessonId)?.lesson.title ||
        '已结束课堂',
      status: 'ended',
    });
    this.#environments.set(observation.lessonId, observation.environment);
    // A metadata-only response must not replace already collected slides.
    if (observation.presentation.slides.length === 0) return;
    await this.applyPresentation(
      observation.environment,
      observation.lessonId,
      observation.presentation,
    );
  }

  private async handleMessage(lessonId: string, value: unknown): Promise<void> {
    const message = record(value);
    const session = this.repository.getSession(lessonId);
    if (!message || !session) return;
    const machine = new LessonStateMachine(session, this.clock);
    if (message.op === 'collectionerror') {
      await this.storage.appendLog({
        level: 'error',
        scope: 'lesson',
        message: '官方课堂数据解析失败。',
        details: {
          lessonId,
          error: String(message.error ?? '未知错误'),
        },
      });
      return;
    }
    if (message.op === 'presentationloaded') {
      const presentation = message.presentation as Presentation | undefined;
      const environment = this.#environments.get(lessonId);
      if (environment && presentation?.lessonId === lessonId) {
        await this.applyPresentation(environment, lessonId, presentation);
      }
      return;
    }
    const event = getRealtimeEvent(message);
    if (!event) return;
    if (event.kind === 'lessonfinished') {
      this.#pendingUnlocks.delete(lessonId);
      this.#pendingPublishes.delete(lessonId);
      machine.apply({
        type: 'lesson.ended',
        lessonId,
        occurredAt: this.clock.now(),
      });
      this.emitNotice({
        kind: 'lesson-finished',
        lessonId,
        dedupeKey: `lesson-finished:${lessonId}`,
        title: '课堂已结束',
        detail: session.lesson.title,
        occurredAt: this.clock.now(),
      });
      return;
    }
    if (event.kind === 'timeline') {
      const timeline = Array.isArray(event.timeline) ? event.timeline : [];
      for (const item of timeline) {
        const piece = record(item);
        if (piece?.type === 'problem')
          await this.applyUnlock(machine, lessonId, piece);
      }
      return;
    }
    if (event.kind === 'unlockproblem') {
      await this.applyUnlock(machine, lessonId, event.problem);
      return;
    }
    if (event.kind === 'answered') {
      const result = machine.apply({
        type: 'problem.answered',
        lessonId,
        occurredAt: this.clock.now(),
        problemId: event.problemId,
        answer: event.answer,
      });
      if (result.applied) {
        await this.storage.appendLog({
          level: 'info',
          scope: 'lesson',
          message: '已同步官方页面作答状态。',
          details: { lessonId, problemId: event.problemId },
        });
      }
      return;
    }
    if (event.kind === 'publish') {
      if (session.lesson.status === 'ended') return;
      this.emitNotice({
        ...event.notice,
        lessonId,
        occurredAt: this.clock.now(),
      });

      // For assessment publishes, try to apply the problem to session
      if (event.notice.kind === 'assessment-publish' && event.rawMessage) {
        await this.applyProblemFromPublish(machine, lessonId, event.rawMessage);
      }
      return;
    }
  }

  private async applyPresentation(
    environment: BrowserEnvironment,
    lessonId: string,
    presentation: Presentation,
  ): Promise<void> {
    const session = this.repository.getSession(lessonId);
    if (!session) return;
    new LessonStateMachine(session, this.clock).apply({
      type: 'presentation.loaded',
      lessonId,
      occurredAt: this.clock.now(),
      presentation,
    });
    if (isClassroomSimulationLesson(lessonId)) {
      this.onPresentation(presentation);
      return;
    }
    await this.storage.putDocument({
      key: `${environment}:presentation:${presentation.id}`,
      kind: 'presentation',
      value: JSON.parse(JSON.stringify(presentation)),
      updatedAt: new Date(this.clock.now()).toISOString(),
      expiresAt: new Date(
        this.clock.now() + 7 * 24 * 60 * 60 * 1000,
      ).toISOString(),
    });
    await this.storage.appendLog({
      level: 'info',
      scope: 'lesson',
      message: '已从官方页面收集课件。',
      details: {
        lessonId,
        presentationId: presentation.id,
        slideCount: presentation.slides.length,
      },
    });
    await this.replayPendingUnlocks(lessonId);
    this.onPresentation(presentation);
    await this.replayPendingPublishes(lessonId);
  }

  private async applyUnlock(
    machine: LessonStateMachine,
    lessonId: string,
    unlocked: Record<string, unknown>,
  ): Promise<void> {
    const problemId = stringId(
      unlocked.problemId ?? unlocked.problem_id ?? unlocked.prob ?? unlocked.id,
    );
    if (!problemId) {
      await this.logUnlockBindingIssue(lessonId, null, 'problem id is missing');
      return;
    }
    const problem = machine.session.problems.get(problemId);
    if (!problem) {
      if (this.deferUnlock(lessonId, problemId, unlocked)) {
        await this.storage.appendLog({
          level: 'info',
          scope: 'lesson',
          message: '题目事件等待课件绑定。',
          details: {
            lessonId,
            problemId,
            reason: 'problem is not loaded',
          },
        });
      }
      return;
    }
    const unlockedAt =
      normalizeTimestamp(unlocked.dt ?? unlocked.unlockedAt) ??
      this.clock.now();
    const limitSeconds = numberValue(unlocked.limit);
    const receivedPresentationId = stringId(
      unlocked.pres ?? unlocked.presentationId,
    );
    const receivedSlideId = stringId(
      unlocked.slideId ?? unlocked.slide_id ?? unlocked.sid,
    );
    if (
      (receivedPresentationId !== null &&
        receivedPresentationId !== problem.presentationId) ||
      (receivedSlideId !== null && receivedSlideId !== problem.slideId)
    ) {
      await this.storage.appendLog({
        level: 'warn',
        scope: 'lesson',
        message: '题目事件关联已按题目 ID 修正。',
        details: {
          lessonId,
          problemId,
          receivedPresentationId,
          receivedSlideId,
          presentationId: problem.presentationId,
          slideId: problem.slideId,
        },
      });
    }
    const result = machine.apply({
      type: 'problem.unlocked',
      lessonId,
      occurredAt: this.clock.now(),
      problemId,
      presentationId: problem.presentationId,
      slideId: problem.slideId,
      unlockedAt,
      deadlineAt:
        limitSeconds !== null && limitSeconds > 0
          ? unlockedAt + limitSeconds * 1000
          : null,
    });
    if (!result.applied) {
      if (
        result.reason === 'presentation is not loaded' ||
        result.reason === 'slide is not loaded'
      ) {
        if (this.deferUnlock(lessonId, problemId, unlocked)) {
          await this.storage.appendLog({
            level: 'info',
            scope: 'lesson',
            message: '题目事件等待课件绑定。',
            details: { lessonId, problemId, reason: result.reason },
          });
        }
        return;
      }
      await this.logUnlockBindingIssue(lessonId, problemId, result.reason);
      return;
    }
    this.removePendingUnlock(lessonId, problemId);
    await this.storage.appendLog({
      level: 'info',
      scope: 'lesson',
      message: '已从官方课堂收集题目事件。',
      details: { lessonId, problemId },
    });
    this.emitNotice({
      kind: 'problem-start',
      lessonId,
      dedupeKey: `problem-start:${lessonId}:${problemId}`,
      title: '习题已发布',
      detail: problem.prompt || '教师开启了一道可作答的习题',
      occurredAt: this.clock.now(),
    });
  }

  private async applyProblemFromPublish(
    machine: LessonStateMachine,
    lessonId: string,
    message: Record<string, unknown>,
  ): Promise<void> {
    // Recheck for each replayed event: the lesson may end between awaits.
    if (machine.session.lesson.status === 'ended') return;

    const problemId =
      firstText(message, ['problemId', 'problem_id', 'problemid', 'id']) ||
      firstText(findEntity(message), [
        'problemId',
        'problem_id',
        'problemid',
        'id',
      ]);

    if (!problemId) return;

    const problem = machine.session.problems.get(problemId);
    if (!problem) {
      this.deferPublish(lessonId, problemId, message);
      await this.storage.appendLog({
        level: 'info',
        scope: 'lesson',
        message: '题目发布事件已接收，等待题目数据加载。',
        details: { lessonId, problemId },
      });
      return;
    }

    machine.apply({
      type: 'problem.published',
      lessonId,
      occurredAt: this.clock.now(),
      problem,
    });

    this.emitNotice({
      kind: 'problem-start',
      lessonId,
      dedupeKey: `problem-start:${lessonId}:${problemId}`,
      title: '习题已发布',
      detail: problem.prompt || '教师开启了一道可作答的习题',
      occurredAt: this.clock.now(),
    });

    await this.storage.appendLog({
      level: 'info',
      scope: 'lesson',
      message: '已应用题目发布事件到状态机。',
      details: { lessonId, problemId },
    });
  }

  private async replayPendingUnlocks(lessonId: string): Promise<void> {
    const pending = this.#pendingUnlocks.get(lessonId);
    const session = this.repository.getSession(lessonId);
    if (!pending || !session) return;
    const machine = new LessonStateMachine(session, this.clock);
    for (const unlocked of [...pending.values()]) {
      await this.applyUnlock(machine, lessonId, unlocked);
    }
  }

  private deferUnlock(
    lessonId: string,
    problemId: string,
    unlocked: Record<string, unknown>,
  ): boolean {
    let pending = this.#pendingUnlocks.get(lessonId);
    if (!pending) {
      pending = new Map();
      this.#pendingUnlocks.set(lessonId, pending);
    }
    const firstObservation = !pending.has(problemId);
    pending.set(problemId, { ...unlocked });
    return firstObservation;
  }

  private removePendingUnlock(lessonId: string, problemId: string): void {
    const pending = this.#pendingUnlocks.get(lessonId);
    if (!pending) return;
    pending.delete(problemId);
    if (pending.size === 0) this.#pendingUnlocks.delete(lessonId);
  }

  private deferPublish(
    lessonId: string,
    problemId: string,
    message: Record<string, unknown>,
  ): void {
    const pending = this.#pendingPublishes.get(lessonId);
    if (pending) {
      pending.push({ ...message });
    } else {
      this.#pendingPublishes.set(lessonId, [{ ...message }]);
    }
  }

  private async replayPendingPublishes(lessonId: string): Promise<void> {
    const pending = this.#pendingPublishes.get(lessonId);
    if (!pending || pending.length === 0) return;
    this.#pendingPublishes.delete(lessonId);
    const session = this.repository.getSession(lessonId);
    if (!session) return;
    const machine = new LessonStateMachine(session, this.clock);
    for (const message of pending) {
      await this.applyProblemFromPublish(machine, lessonId, message);
    }
  }

  private async logUnlockBindingIssue(
    lessonId: string,
    problemId: string | null,
    reason: string | null,
  ): Promise<void> {
    await this.storage.appendLog({
      level: 'warn',
      scope: 'lesson',
      message: '官方题目事件无法绑定。',
      details: { lessonId, problemId, reason: reason ?? 'unknown reason' },
    });
  }

  private async resetSimulation(): Promise<void> {
    this.#simulationRound++;
    this.#simulationNoticeTimes.clear();
    this.#pendingUnlocks.delete(simulationLessonId);
    this.#pendingPublishes.delete(simulationLessonId);
    const session = this.repository.upsertLesson({
      id: simulationLessonId,
      title: '本地课堂模拟',
      status: 'active',
    });
    // Normal presentation refreshes intentionally preserve answers and timers.
    session.presentations.clear();
    session.slides.clear();
    session.problems.clear();
    session.problemStates.clear();
    await this.applyPresentation('standard', simulationLessonId, {
      id: 'simulation-presentation',
      lessonId: simulationLessonId,
      title: '本地模拟课件',
      width: 1600,
      height: 900,
      slides: [
        {
          id: 'simulation-slide-1',
          index: 0,
          title: '课堂开始',
          imageUrl: null,
          problem: null,
        },
        {
          id: 'simulation-slide-2',
          index: 1,
          title: '对象题目',
          imageUrl: null,
          problem: {
            id: 'simulation-problem-object',
            lessonId: simulationLessonId,
            presentationId: 'simulation-presentation',
            slideId: 'simulation-slide-2',
            type: 'single-choice',
            prompt: '模拟题：Windows 发行版是否收到了对象题目事件？',
            options: ['是', '否'],
            blanks: [],
            result: null,
          },
        },
        {
          id: 'simulation-slide-3',
          index: 2,
          title: '标量题目',
          imageUrl: null,
          problem: {
            id: 'simulation-problem-scalar',
            lessonId: simulationLessonId,
            presentationId: 'simulation-presentation',
            slideId: 'simulation-slide-3',
            type: 'single-choice',
            prompt: '模拟题：标量 problem ID 是否被正确正规化？',
            options: ['是', '否'],
            blanks: [],
            result: null,
          },
        },
      ],
    });
    this.#simulation = {
      lessonId: simulationLessonId,
      status: 'active',
      currentSlide: 1,
      publishedProblemIds: [],
      lastEvent: '模拟课堂已重置',
    };
  }

  private emitNotice(notice: ClassroomNotice): void {
    const times = isClassroomSimulationLesson(notice.lessonId)
      ? this.#simulationNoticeTimes
      : this.#noticeTimes;
    const previous = times.get(notice.dedupeKey);
    if (
      previous !== undefined &&
      notice.occurredAt - previous < noticeDedupeWindow
    ) {
      return;
    }
    times.set(notice.dedupeKey, notice.occurredAt);
    // The renderer also deduplicates notices. Do not suppress a new round.
    this.onNotice(
      times === this.#simulationNoticeTimes
        ? {
            ...notice,
            dedupeKey: `simulation:${this.#simulationRound}:${notice.dedupeKey}`,
          }
        : notice,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringId(value: unknown): string | null {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : null;
}

function numberValue(value: unknown): number | null {
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}
