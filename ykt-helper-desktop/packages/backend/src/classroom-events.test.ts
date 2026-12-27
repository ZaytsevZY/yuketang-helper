import { describe, expect, it } from 'vitest';

import { getRealtimeEvent } from './services/classroom-events.js';

describe('classroom realtime events', () => {
  it('ignores empty answer arrays from classroom refreshes', () => {
    expect(
      getRealtimeEvent({ op: 'problemanswered', problemId: 'p', answer: [] }),
    ).toBeNull();
    expect(
      getRealtimeEvent({
        op: 'problemanswered',
        problemId: 'p',
        answer: ['B'],
      }),
    ).toMatchObject({ kind: 'answered', answer: ['B'] });
  });
  it('normalizes object and scalar problem publish messages', () => {
    expect(
      getRealtimeEvent({
        op: 'unlockproblem',
        problem: { problemId: 11, pres: 9 },
      }),
    ).toMatchObject({
      kind: 'unlockproblem',
      problem: { problemId: 11, pres: 9 },
    });
    expect(
      getRealtimeEvent({
        op: 'unlockproblem',
        problem: 12,
        pres: 9,
        sid: 10,
        limit: 60,
      }),
    ).toMatchObject({
      kind: 'unlockproblem',
      problem: { prob: 12, pres: 9, sid: 10, limit: 60 },
    });
  });

  it('reports courseware publication but ignores display and page events', () => {
    expect(
      getRealtimeEvent({
        op: 'publishpresentation',
        presentation: { id: 7, title: '新课件' },
      }),
    ).toMatchObject({
      kind: 'publish',
      notice: { kind: 'courseware-publish', detail: '新课件' },
    });
    expect(
      getRealtimeEvent({ op: 'presentationdisplay', presentation: 7 }),
    ).toBeNull();
    expect(getRealtimeEvent({ op: 'slidechanged', slide: 2 })).toBeNull();
  });

  it.each([
    { problem: ' 12345 ' },
    { prob: 12345 },
    { id: 'event-1', problem: { id: '12345' } },
    { id: 'event-1', data: { payload: [{ problem: 12345 }] } },
    { id: 'event-1', quiz: { id: 'quiz-1', problem_id: 12345 } },
    { problemId: 12345, quiz: { id: 'quiz-1' } },
    { problem: { id: 'other', problemid: 12345 } },
    { id: 12345 },
    { id: 'event-1', data: { id: 12345 } },
  ])('resolves a single problem in %o', (message) => {
    expect(
      getRealtimeEvent({ op: 'publishproblem', ...message }),
    ).toMatchObject({
      kind: 'publish',
      notice: {
        kind: 'assessment-publish',
        problemId: '12345',
        title: '习题已发布',
      },
    });
  });

  it('keeps the legacy id when a wrapper only supplies the question title', () => {
    expect(
      getRealtimeEvent({
        op: 'probleminfo',
        id: 11,
        data: { title: 'Question 11' },
      }),
    ).toMatchObject({
      notice: { problemId: '11', detail: 'Question 11' },
    });
  });

  it.each([
    { op: 'publishquiz', id: 11 },
    { op: 'probleminfo', quiz: { id: 11 } },
    { op: 'probleminfo', id: 11, problemGroupId: 12 },
    { op: 'probleminfo', id: 11, problemIds: [12, 13] },
    { op: 'probleminfo', id: 11, quizid: 12 },
    { op: 'probleminfo', data: { id: 11 }, payload: { id: 12 } },
    { op: 'publishproblem', presentation: { problem: 11 } },
    { op: 'publishproblem', id: 11, problem: true },
    { op: 'publishproblem', id: 11, problem: { id: ' ' } },
    { op: 'publishproblem', payload: [{ problem: 11 }, { problem: 12 }] },
    { op: 'publishpresentation', problemId: 11 },
  ])('does not infer a single problem from %o', (message) => {
    const event = getRealtimeEvent(message);
    expect(event?.kind).toBe('publish');
    if (event?.kind === 'publish')
      expect(event.notice.problemId).toBeUndefined();
  });

  it('separates duplicate keys by lesson, problem and assessment type', () => {
    const key = (lesson: string, message: Record<string, unknown>) => {
      const event = getRealtimeEvent(message, lesson);
      return event?.kind === 'publish' ? event.notice.dedupeKey : null;
    };
    const publish = { op: 'publishproblem', problem: 11 };
    expect(key('7', publish)).toEqual(
      key('7', { op: 'probleminfo', id: 'event', problemid: 11 }),
    );
    expect(key('7', publish)).not.toEqual(key('8', publish));
    expect(key('7', publish)).not.toEqual(
      key('7', { op: 'publishquiz', id: 11 }),
    );
  });
});
