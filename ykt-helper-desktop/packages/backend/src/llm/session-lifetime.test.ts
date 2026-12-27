import { afterEach, describe, expect, it, vi } from 'vitest';

import { BackendRuntime } from '../runtime.js';
import { LlmSessionManager } from './session-manager.js';

const week = 7 * 24 * 60 * 60 * 1000;
const initialMessages = [
  { role: 'system', content: 'Instructions' },
  { role: 'user', content: 'Question' },
];
const question = {
  problemId: 'problem',
  profileKey: 'profile',
  initialMessages,
  userMessage: 'Question',
  retry: false,
};
const ask = (sessionId: string) => ({ ...question, sessionId });
const follow = (sessionId: string, userMessage = 'Why?') => ({
  ...ask(sessionId),
  userMessage,
  requireSession: true,
});

describe('AI conversation lifetime', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['success', 'failure'])(
    'starts idle time at %s, never during an active request',
    (outcome) => {
      let now = 100;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const sessions = new LlmSessionManager();
      const first = sessions.begin(ask('one'));
      now += week + 1;
      sessions.begin(ask('two'));
      sessions.assertCurrent(first);
      if (outcome === 'success') sessions.complete(first, 'answer');
      else sessions.fail(first);
      now += week - 1;
      const next = sessions.begin(follow('one'));
      expect(next.isNewSession).toBe(false);
      sessions.complete(next, 'second');
      now += week;
      expect(() => sessions.begin(follow('one'))).toThrow('新建对话');
      const fresh = sessions.begin(ask('one'));
      expect(fresh.isNewSession).toBe(true);
      expect(fresh.messages).toEqual(initialMessages);
    },
  );

  it('evicts the least recently finished idle conversation even within one clock tick', () => {
    vi.spyOn(Date, 'now').mockReturnValue(100);
    const sessions = new LlmSessionManager();
    const slow = sessions.begin(ask('slow'));
    for (let i = 0; i < 63; i++)
      sessions.complete(sessions.begin(ask(String(i))), 'done');
    sessions.complete(sessions.begin(follow('0')), 'recently reused');
    sessions.complete(slow, 'last to finish');
    sessions.begin(ask('new'));
    expect(() => sessions.begin(follow('1'))).toThrow('新建对话');
    expect(sessions.begin(follow('0')).isNewSession).toBe(false);
    expect(sessions.begin(follow('slow')).isNewSession).toBe(false);
  });

  it('keeps active requests, permits a retry at capacity and frees a slot on failure', () => {
    const sessions = new LlmSessionManager();
    const turns = Array.from({ length: 64 }, (_, i) =>
      sessions.begin(ask(String(i))),
    );
    expect(() => sessions.begin(ask('extra'))).toThrow('繁忙');
    for (const turn of turns) sessions.assertCurrent(turn);
    const retry = sessions.begin({ ...follow('1'), retry: true });
    expect(turns[1]!.signal.aborted).toBe(true);
    sessions.fail(turns[0]!);
    sessions.begin(ask('extra'));
    sessions.assertCurrent(retry);
    expect(() => sessions.begin(follow('0'))).toThrow('新建对话');
  });

  it('ignores late completion and failure after the same ID is recreated', () => {
    const sessions = new LlmSessionManager();
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const old = sessions.begin(ask('id'));
    sessions.complete(old, 'first');
    now.mockReturnValue(week);
    const fresh = sessions.begin(ask('id'));
    expect(sessions.complete(old, 'late')).toBe(false);
    sessions.fail(old);
    sessions.assertCurrent(fresh);
    expect(sessions.complete(fresh, 'current')).toBe(true);
  });

  it('keeps the replaced initial context and recent complete exchanges on follow-up and retry', () => {
    const sessions = new LlmSessionManager();
    const root = sessions.begin(ask('long'));
    const prefix = [
      initialMessages[0],
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'fixture' } }],
      },
      { role: 'user', content: 'Transcription' },
    ];
    sessions.complete(sessions.replaceInitialMessages(root, prefix), 'initial');
    for (let i = 1; i <= 36; i++) {
      const next = sessions.begin(follow('long', 'q' + i));
      expect(next.messages.length).toBeLessThanOrEqual(prefix.length + 24);
      sessions.complete(next, 'a' + i);
    }
    const retry = sessions.begin({ ...follow('long'), retry: true });
    const pairs = Array.from({ length: 11 }, (_, i) => [
      { role: 'user', content: 'q' + (i + 25) },
      { role: 'assistant', content: 'a' + (i + 25) },
    ]).flat();
    expect(retry.messages).toEqual([
      ...prefix,
      ...pairs,
      { role: 'user', content: 'q36' },
    ]);
    expect(retry.initialUserMessage).toBe('Question');
    expect(sessions.complete(retry, 'replacement')).toBe(true);
  });

  it('restores a previous answer if regeneration fails or is superseded', () => {
    const sessions = new LlmSessionManager();
    sessions.complete(sessions.begin(ask('retry')), 'original');
    const retry = () => sessions.begin({ ...follow('retry'), retry: true });
    const pending = retry();
    expect(pending.messages).toEqual(initialMessages);
    sessions.fail(pending);
    const second = retry();
    expect(second.messages).toEqual(initialMessages);
    const next = sessions.begin(follow('retry'));
    expect(next.messages).toEqual([
      ...initialMessages,
      { role: 'assistant', content: 'original' },
      { role: 'user', content: 'Why?' },
    ]);
    expect(sessions.complete(second, 'late')).toBe(false);
  });

  it('also bounds consecutive follow-ups without successful answers', () => {
    const sessions = new LlmSessionManager();
    sessions.fail(sessions.begin(ask('failed')));
    for (let i = 0; i < 50; i++)
      sessions.fail(sessions.begin(follow('failed', 'q' + i)));
    const last = sessions.begin({ ...follow('failed'), retry: true });
    expect(last.messages).toEqual([
      ...initialMessages,
      ...Array.from({ length: 24 }, (_, i) => ({
        role: 'user',
        content: 'q' + (26 + i),
      })),
    ]);
  });

  it('refuses a desktop follow-up or retry with missing context before calling a provider', async () => {
    const requests: unknown[] = [];
    const runtime = new BackendRuntime({
      fetcher: vi.fn(async (url, init) => {
        if (String(url).endsWith('/models'))
          return Response.json({ data: [{ id: 'text' }] });
        requests.push(init?.body);
        const content = requests.length === 2 ? ' ' : 'answer';
        return Response.json({ choices: [{ message: { content } }] });
      }),
    });
    await runtime.start();
    try {
      await runtime.facade.connectAiProfile({
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'fixture',
      });
      const send = (requireSession: boolean, retry = false) =>
        runtime.facade.generateAnswerProposal({
          contextId: 'topic',
          sessionId: 'chat',
          customPrompt: 'Explain',
          requireSession,
          retry,
        });
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      expect((await send(false)).status).toBe('ready');
      expect((await send(true, true)).status).toBe('failed');
      expect((await send(true)).status).toBe('ready');
      expect(JSON.parse(String(requests.at(-1))).messages).toContainEqual({
        role: 'assistant',
        content: 'answer',
      });
      clock.mockReturnValue(now + week);
      for (const retry of [false, true]) {
        const result = await send(true, retry);
        expect(result.status).toBe('failed');
        expect(result.failureReason).toContain('新建对话');
      }
      expect(requests).toHaveLength(3);
      expect((await send(false)).status).toBe('ready');
    } finally {
      await runtime.stop();
    }
  });
});
