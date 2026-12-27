import type { Lesson, ProblemContext } from '@ykt/contracts';

export function remainingTime(deadlineAt: number | null, now: number): string {
  if (deadlineAt === null || !Number.isFinite(deadlineAt)) return '时限未知';
  const seconds = Math.ceil((deadlineAt - now) / 1000);
  if (seconds <= 0) return '已截止';
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return [
    ...(hours ? [two(hours)] : []),
    two(Math.floor(seconds / 60) % 60),
    two(seconds % 60),
  ].join(':');
}

function deadline(problem: ProblemContext) {
  return problem.deadlineAt !== null && Number.isFinite(problem.deadlineAt)
    ? problem.deadlineAt
    : Infinity;
}

// Do not mutate the problem used for validation and submission.
export function displayStatus(
  problem: ProblemContext,
  lesson: Lesson | undefined,
  now: number,
) {
  const end = deadline(problem);
  return problem.status === 'available' &&
    (end <= now || lesson?.status === 'ended')
    ? 'expired'
    : problem.status;
}

export function summarizeClassroom(
  lesson: Lesson,
  problems: readonly ProblemContext[],
  now: number,
) {
  const counts = { locked: 0, answered: 0, expired: 0, available: 0 };
  const pending: { problem: ProblemContext; index: number; end: number }[] = [];
  let total = 0;
  for (const problem of problems) {
    if (problem.lessonId !== lesson.id) continue;
    total++;
    const status = displayStatus(problem, lesson, now);
    counts[status]++;
    if (status === 'available')
      pending.push({ problem, index: total, end: deadline(problem) });
  }
  pending.sort((a, b) => a.end - b.end || a.index - b.index);
  return { total, counts, pending };
}
