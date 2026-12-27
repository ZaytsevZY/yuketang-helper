import type { AnswerValue, ClassroomNotice } from '@ykt/contracts';

type RealtimeEvent =
  | { kind: 'timeline'; timeline: unknown }
  | { kind: 'unlockproblem'; problem: Record<string, unknown> }
  | { kind: 'answered'; problemId: string; answer: AnswerValue }
  | { kind: 'lessonfinished' }
  | {
      kind: 'publish';
      notice: Omit<ClassroomNotice, 'lessonId' | 'occurredAt'>;
    }
  | null;

const assessmentMarkers = [
  'problem',
  'quiz',
  'exam',
  'test',
  'exercise',
  'paper',
];
const coursewareMarkers = ['presentation', 'courseware', 'ppt', 'slide'];
const publishAction = /^(send|publish|open|start|release)/;
const assessmentPublishAction = /^(send|publish|start|release)/;
const coursewarePublishAction = /^(send|publish|release)/;
const nestedKeys = ['data', 'payload', 'result', 'content'];
const problemKeys = ['problemId', 'problem_id', 'problemid', 'prob', 'problem'];
const entityKeys = [
  'quiz',
  'exam',
  'test',
  'exercise',
  'paper',
  'problemGroup',
  'problem_group',
  'problem',
  'presentation',
  'courseware',
  'activity',
];

export function getRealtimeEvent(
  message: Record<string, unknown>,
  lessonId?: string,
): RealtimeEvent {
  const op = normalizeOp(message);
  if (op === 'fetchtimeline') {
    return { kind: 'timeline', timeline: message.timeline };
  }
  if (op === 'unlockproblem') {
    const rawProblem = message.problem;
    return {
      kind: 'unlockproblem',
      problem:
        rawProblem &&
        typeof rawProblem === 'object' &&
        !Array.isArray(rawProblem)
          ? { ...message, ...(rawProblem as Record<string, unknown>) }
          : {
              ...message,
              prob: message.prob ?? rawProblem ?? message.problemid,
            },
    };
  }
  if (op === 'problemanswered') {
    const problemId = firstText(message, [
      'problemId',
      'problem_id',
      'problemid',
      'id',
    ]);
    const answer = answerValue(message.answer ?? message.result);
    return problemId && answer ? { kind: 'answered', problemId, answer } : null;
  }
  if (op === 'lessonfinished') return { kind: 'lessonfinished' };

  const category = publishCategory(op);
  if (!category) return null;
  const entity = findEntity(message);
  const problemId =
    category === 'assessment' ? publishedProblemId(message, op, lessonId) : '';
  if (problemId === null) return null;
  const id =
    problemId ||
    firstText(entity, identifierKeys) ||
    findNestedText(message, identifierKeys) ||
    op;
  const detail =
    firstText(entity, ['title', 'name', 'subject', 'label', 'body']) ||
    firstText(message, ['title', 'name', 'subject', 'label']) ||
    (problemId ? '教师发布了一道习题' : '教师发布了新的课堂内容');
  const kind = `${category}-publish` as const;
  const title = {
    assessment: problemId ? '习题已发布' : '考试/测试题组已发布',
    courseware: '课件已发布',
    other: '课堂内容已发布',
  }[category];
  return {
    kind: 'publish',
    notice: {
      kind,
      ...(problemId ? { problemId } : {}),
      dedupeKey:
        category === 'assessment'
          ? `assessment:${JSON.stringify([lessonId, problemId ? 'problem' : 'group', id])}`
          : `${category}:${id}`,
      title,
      detail,
    },
  };
}

function scalarId(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return Number.isSafeInteger(value) ? String(value) : '';
}

// A publish can carry an event id, a quiz id and a problem id at once.
// Only a single unambiguous problem should produce a problem-start notice.
function publishedProblemId(
  message: Record<string, unknown>,
  op: string,
  lessonId?: string,
): string | null {
  const sources = new Set([message]);
  const ids = new Set<string>();
  const nestedIds = new Set<string>();
  // Bare "id" is a legacy format for individual problems only.
  let bareId = /^(probleminfo|(send|publish|start|release)problem)$/.test(op);
  for (const source of sources) {
    if (source !== message && 'id' in source)
      nestedIds.add(scalarId(source.id));
    for (const key of ['lessonId', 'lessonid', 'lesson_id']) {
      if (lessonId && source[key] != null && scalarId(source[key]) !== lessonId)
        return null;
    }
    for (const key of problemKeys) {
      const id = scalarId(source[key]);
      if (id) ids.add(id);
    }
    const problem = record(source.problem);
    if (problem && !problemKeys.some((key) => key in problem)) {
      const id = scalarId(problem.id);
      if (id) ids.add(id);
    }
    for (const key of Object.keys(source)) {
      if (key !== 'id' && publishIdentifiers.has(normalizeKey(key)))
        bareId = false;
      if (coursewareMarkers.includes(key)) continue;
      const wrapper = nestedKeys.includes(key);
      if (!wrapper && !entityKeys.includes(key)) continue;
      const nested = source[key];
      for (const item of wrapper && Array.isArray(nested) ? nested : [nested]) {
        const child = record(item);
        if (child) sources.add(child);
      }
    }
  }
  if (ids.size === 1) return [...ids][0]!;
  if (!bareId || nestedIds.size > 1) return '';
  return [...nestedIds][0] ?? scalarId(message.id);
}

function publishCategory(
  op: string,
): 'assessment' | 'courseware' | 'other' | null {
  if (op === 'probleminfo') return 'assessment';
  if (assessmentMarkers.some((marker) => op.includes(marker))) {
    return assessmentPublishAction.test(op) ? 'assessment' : null;
  }
  if (coursewareMarkers.some((marker) => op.includes(marker))) {
    return coursewarePublishAction.test(op) ? 'courseware' : null;
  }
  return publishAction.test(op) ? 'other' : null;
}

function normalizeOp(message: Record<string, unknown>): string {
  return String(message.op ?? message.type ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function findEntity(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const queue: unknown[] = [message];
  const visited = new Set<object>();
  let fallback = message;
  while (queue.length) {
    const current = record(queue.shift());
    if (!current || visited.has(current)) continue;
    visited.add(current);
    for (const key of entityKeys) {
      const entity = record(current[key]);
      if (entity) return entity;
    }
    for (const key of nestedKeys) {
      const nested = current[key];
      const nestedRecord = record(nested);
      if (nestedRecord) fallback = nestedRecord;
      if (Array.isArray(nested)) queue.push(...nested);
      else if (nestedRecord) queue.push(nestedRecord);
    }
  }
  return fallback;
}

const identifierKeys = [
  'id',
  'uuid',
  'quizId',
  'quiz_id',
  'examId',
  'exam_id',
  'testId',
  'test_id',
  'exerciseId',
  'exercise_id',
  'presentationId',
  'presentation_id',
  'problemId',
  'problem_id',
  'problemid',
  'problem',
  'presentation',
  'activityId',
  'activity_id',
];
function normalizeKey(key: string): string {
  return key.replaceAll('_', '').toLowerCase();
}

const publishIdentifiers = new Set(
  [
    ...identifierKeys,
    ...entityKeys,
    ...problemKeys,
    'paperId',
    'problemGroupId',
    'problemIds',
    'problems',
    'problemList',
    'groupId',
  ].map(normalizeKey),
);

export function firstText(
  source: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const value = source[key];
    if (
      value !== undefined &&
      value !== null &&
      typeof value !== 'object' &&
      String(value).trim()
    ) {
      return String(value).trim();
    }
  }
  return '';
}

function findNestedText(
  source: Record<string, unknown>,
  keys: readonly string[],
): string {
  const queue: unknown[] = [source];
  const visited = new Set<object>();
  while (queue.length) {
    const current = record(queue.shift());
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const value = firstText(current, keys);
    if (value) return value;
    for (const key of nestedKeys) {
      const nested = current[key];
      if (Array.isArray(nested)) queue.push(...nested);
      else if (record(nested)) queue.push(nested);
    }
  }
  return '';
}

function answerValue(value: unknown): AnswerValue | null {
  if (
    Array.isArray(value) &&
    value.some((item) => typeof item === 'string' && item.trim()) &&
    value.every((item) => typeof item === 'string')
  ) {
    return [...value];
  }
  const answer = record(value);
  if (!answer || typeof answer.content !== 'string') return null;
  return {
    content: answer.content,
    pics: Array.isArray(answer.pics)
      ? answer.pics.filter((item): item is string => typeof item === 'string')
      : [],
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
