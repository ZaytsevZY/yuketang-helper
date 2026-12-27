import { randomUUID } from 'node:crypto';

const maxSessions = 64;
const maxHistoryMessages = 24;
const idleTimeout = 7 * 24 * 60 * 60 * 1000;

interface SessionState {
  readonly problemId: string;
  readonly profileKey: string;
  readonly messages: unknown[];
  readonly initialUserMessage: string;
  idleSince: number;
  hasReply: boolean;
  replacedReply?: unknown;
  initialMessageCount: number;
  requestVersion: number;
  activeRequest: AbortController | undefined;
  automaticSlide: LlmTurn['automaticSlide'];
  imageModelKey: string | undefined;
}

export interface BeginLlmTurnInput {
  readonly sessionId?: string;
  readonly problemId: string;
  readonly profileKey: string;
  readonly initialMessages: readonly unknown[];
  readonly requireSession?: boolean;
  readonly userMessage: string;
  readonly retry: boolean;
}

export interface LlmTurn {
  readonly sessionId: string;
  readonly requestVersion: number;
  readonly messages: readonly unknown[];
  readonly signal: AbortSignal;
  readonly hasReply: boolean;
  readonly isNewSession: boolean;
  readonly initialUserMessage: string;
  readonly automaticSlide:
    { readonly extraImages: readonly string[] } | undefined;
  readonly imageModelKey: string | undefined;
}

export class LlmSessionManager {
  readonly #sessions = new Map<string, SessionState>();
  // Validation may reject a completed generation. Retain its predecessor only
  // for the lifetime of the corresponding turn, never in the outgoing history.
  readonly #replacements = new WeakMap<
    LlmTurn,
    { reply: unknown; previous: unknown }
  >();

  begin(input: BeginLlmTurnInput): LlmTurn {
    const sessionId = input.sessionId?.trim() || randomUUID();
    if (sessionId.length > 128) throw new Error('AI 会话 ID 过长。');

    // Expire lazily, without one timer per conversation.
    const now = Date.now();
    for (const [id, state] of this.#sessions) {
      if (!state.activeRequest && now - state.idleSince >= idleTimeout)
        this.#sessions.delete(id);
    }
    if (input.requireSession && !this.#sessions.has(sessionId))
      throw new Error('AI 会话上下文已失效，请新建对话。');

    let session = this.#sessions.get(sessionId);
    const isNewSession = !session;
    if (!session) {
      session = {
        problemId: input.problemId,
        profileKey: input.profileKey,
        messages: [...input.initialMessages],
        initialUserMessage: input.userMessage,
        idleSince: now,
        hasReply: false,
        initialMessageCount: input.initialMessages.length,
        requestVersion: 0,
        activeRequest: undefined,
        automaticSlide: undefined,
        imageModelKey: undefined,
      };
      if (this.#sessions.size >= maxSessions) {
        // Insertion order of idle entries is the order they last finished.
        const oldest = [...this.#sessions].find(([, s]) => !s.activeRequest);
        if (!oldest) throw new Error('AI 会话繁忙，请稍后重试。');
        this.#sessions.delete(oldest[0]);
      }
      this.#sessions.set(sessionId, session);
    } else {
      if (session.problemId !== input.problemId) {
        throw new Error('AI 会话与当前题目不匹配。');
      }
      if (session.profileKey !== input.profileKey) {
        throw new Error('AI 服务已切换，请新建对话，历史消息未发送。');
      }
      if (input.retry) {
        if (messageRole(session.messages.at(-1)) === 'assistant') {
          session.replacedReply = session.messages.pop();
        }
      } else {
        const message = input.userMessage.trim();
        if (!message) throw new Error('请输入要追问的内容。');
        restoreReply(session);
        session.messages.push({ role: 'user', content: message });
      }
    }

    trimHistory(session);
    const previous = session.activeRequest;
    const controller = new AbortController();
    session.activeRequest = controller;
    session.requestVersion += 1;
    previous?.abort();
    return {
      sessionId,
      requestVersion: session.requestVersion,
      messages: [...session.messages],
      signal: controller.signal,
      hasReply: session.hasReply,
      isNewSession,
      initialUserMessage: session.initialUserMessage,
      automaticSlide: session.automaticSlide,
      imageModelKey: session.imageModelKey,
    };
  }

  assertCurrent(turn: LlmTurn): void {
    const session = this.#sessions.get(turn.sessionId);
    if (
      turn.signal.aborted ||
      session?.requestVersion !== turn.requestVersion ||
      session.activeRequest?.signal !== turn.signal
    ) {
      throw new Error('此请求已取消或被较新的请求替代。');
    }
  }

  expectSlide(turn: LlmTurn, extraImages: readonly string[]): void {
    this.assertCurrent(turn);
    this.#sessions.get(turn.sessionId)!.automaticSlide = {
      extraImages: [...extraImages],
    };
  }

  replaceInitialMessages(
    turn: LlmTurn,
    messages: readonly unknown[],
    automaticSlide?: LlmTurn['automaticSlide'],
    imageModelKey?: string,
  ): LlmTurn {
    this.assertCurrent(turn);
    const session = this.#sessions.get(turn.sessionId)!;
    session.messages.splice(0, session.initialMessageCount, ...messages);
    session.initialMessageCount = messages.length;
    session.automaticSlide = automaticSlide;
    // Only a completed request can confirm support for the replacement images.
    session.imageModelKey = undefined;
    return {
      ...turn,
      automaticSlide,
      imageModelKey,
      messages: [...session.messages],
    };
  }

  complete(turn: LlmTurn, content: string): boolean {
    const session = this.#sessions.get(turn.sessionId);
    if (
      !session ||
      session.requestVersion !== turn.requestVersion ||
      turn.signal.aborted ||
      session.activeRequest?.signal !== turn.signal
    )
      return false;
    session.activeRequest = undefined;
    if (content.trim()) session.imageModelKey = turn.imageModelKey;
    session.messages.push({ role: 'assistant', content });
    session.hasReply = true;
    if (session.replacedReply) {
      this.#replacements.set(turn, {
        reply: session.messages.at(-1),
        previous: session.replacedReply,
      });
      delete session.replacedReply;
    }
    trimHistory(session);
    this.#markIdle(turn.sessionId, session);
    return true;
  }

  fail(turn: LlmTurn): void {
    const session = this.#sessions.get(turn.sessionId);
    const replacement = this.#replacements.get(turn);
    if (
      session &&
      replacement &&
      session.messages.at(-1) === replacement.reply
    ) {
      session.messages[session.messages.length - 1] = replacement.previous;
      this.#replacements.delete(turn);
      return;
    }
    const request = session?.activeRequest;
    // An evicted ID may already refer to a different turn with the same version.
    if (!session || request?.signal !== turn.signal) return;
    session.activeRequest = undefined;
    restoreReply(session);
    this.#markIdle(turn.sessionId, session);
    request.abort();
  }

  #markIdle(id: string, session: SessionState): void {
    session.idleSince = Date.now();
    this.#sessions.delete(id);
    this.#sessions.set(id, session);
  }
}

// Only a successful regeneration should replace the last visible reply.
function restoreReply(session: SessionState): void {
  if (session.replacedReply) {
    session.messages.push(session.replacedReply);
    delete session.replacedReply;
  }
}

// Preserve the entire initial prompt, including any images. If the cut
// separates a follow-up from its answer, discard that answer as well.
function trimHistory(session: SessionState): void {
  const { messages, initialMessageCount: start } = session;
  const excess = messages.length - start - maxHistoryMessages;
  if (excess <= 0) return;
  const orphan = messageRole(messages[start + excess]) === 'assistant';
  messages.splice(start, excess + Number(orphan));
}

function messageRole(value: unknown): string | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? String((value as { role?: unknown }).role ?? '')
    : undefined;
}
