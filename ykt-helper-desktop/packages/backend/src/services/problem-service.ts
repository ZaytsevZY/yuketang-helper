import { createHash } from 'node:crypto';

import {
  ErrorCode,
  YuketangError,
  type AnswerInput,
  type ProblemContext,
  type ProblemOcr,
  type ValidationResult,
} from '@ykt/contracts';

import type { LessonRepository } from '../repositories/lesson-repository.js';
import { AnswerService } from './answer-service.js';
import { systemClock, type Clock } from '../workflows/lesson-state-machine.js';

export class ProblemService {
  constructor(
    private readonly repository: LessonRepository,
    private readonly clock: Clock = systemClock,
    private readonly answers = new AnswerService(),
    private readonly getOcr?: (
      problem: ProblemContext,
    ) => ProblemOcr | undefined,
  ) {}

  getProblem(problemId: string, lessonId?: string): ProblemContext {
    const session =
      lessonId === undefined
        ? this.repository.findProblem(problemId)?.session
        : this.repository.getSession(lessonId);
    const problem = session?.getProblemContext(problemId, this.clock.now());
    if (!problem || problem.lessonId !== session?.lesson.id) {
      throw new YuketangError({
        code: ErrorCode.NotFound,
        message:
          lessonId === undefined
            ? `Problem ${problemId} was not found.`
            : '当前课堂中未找到对应题目，请刷新后重试。',
      });
    }
    const ocr = this.getOcr?.(problem);
    return ocr ? { ...problem, ocr } : problem;
  }

  // Keep an opaque revision with the proposal, without storing the slide URL.
  revision(problem: ProblemContext): string {
    const page = this.repository
      .getSession(problem.lessonId)
      ?.presentations.get(problem.presentationId)
      ?.slides.find((slide) => slide.id === problem.slideId);
    return createHash('sha256')
      .update(
        JSON.stringify([
          problem.lessonId,
          problem.id,
          problem.presentationId,
          problem.slideId,
          problem.type,
          problem.prompt,
          problem.options,
          problem.blanks,
          problem.optionMappingIssue,
          page?.problem?.id,
          page?.imageUrl,
        ]),
      )
      .digest('hex');
  }

  validateAnswer(input: AnswerInput): ValidationResult {
    return this.answers.validate(
      this.getProblem(input.problemId, input.lessonId),
      input.answer,
      input.allowOcrMappingMismatch === true,
      input.confirmedBy,
    );
  }

  validateAnswerFormat(input: AnswerInput): ValidationResult {
    return this.answers.validateFormat(
      this.getProblem(input.problemId, input.lessonId),
      input.answer,
      input.allowOcrMappingMismatch === true,
    );
  }

  listProblems(lessonId: string): readonly ProblemContext[] {
    const session = this.repository.getSession(lessonId);
    if (!session) return [];
    const now = this.clock.now();
    return [...session.problems.keys()].flatMap((id) => {
      const problem = session.getProblemContext(id, now);
      return problem?.lessonId === lessonId ? [problem] : [];
    });
  }
}
