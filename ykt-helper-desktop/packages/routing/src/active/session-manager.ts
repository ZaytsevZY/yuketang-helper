import type { BrowserEnvironment } from '@ykt/contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { hostAdapterFor } from './host-adapter.js';
import type {
  ActiveHttpResponse,
  BrowserCredentials,
  CheckinResult,
  SessionCredentialSource,
} from './types.js';

interface LessonTokenState extends CheckinResult {
  environment: BrowserEnvironment;
}

export class SessionManager {
  readonly #headerCheck = new AsyncLocalStorage<() => void>();
  readonly #identities = new Map<
    BrowserEnvironment,
    { key: string; version: number; userId: string | null }
  >();
  #version = 0;
  readonly #credentials = new Map<BrowserEnvironment, BrowserCredentials>();
  readonly #loadedBearerTokens = new Map<BrowserEnvironment, string | null>();
  readonly #lessonTokens = new Map<string, LessonTokenState>();

  constructor(
    private readonly source: SessionCredentialSource,
    private readonly now: () => number = Date.now,
  ) {}

  // A credential load can reveal an account change. Keep the check local
  // to this operation, including any retries, without affecting other requests.
  withHeaderCheck<T>(check: () => void, run: () => Promise<T>): Promise<T> {
    return this.#headerCheck.run(check, run);
  }

  /** Local credential lookup only; keep secrets out of cache keys and Renderer. */
  async cacheScope(environment: BrowserEnvironment): Promise<string> {
    const credentials = await this.source.load(environment);
    const scope = this.#cacheKey(credentials);
    this.#observeIdentity(environment, credentials, scope);
    return scope;
  }

  // A new session without a user_id must not inherit the previous identity.
  // Only expose a local version, never cookies or their digests.
  async refreshIdentity(environment: BrowserEnvironment): Promise<void> {
    const credentials = await (this.source.loadIdentity?.(environment) ??
      this.source.load(environment));
    this.#observeIdentity(environment, credentials);
  }

  identityVersion(environment: BrowserEnvironment): number {
    return this.#identities.get(environment)?.version ?? 0;
  }

  #observeIdentity(
    environment: BrowserEnvironment,
    credentials: BrowserCredentials,
    scope?: string,
  ) {
    const key = credentials.userId
      ? 'user:' + credentials.userId
      : 'session:' + (scope ?? this.#cacheKey(credentials));
    if (this.#identities.get(environment)?.key !== key)
      this.#identities.set(environment, {
        key,
        version: ++this.#version,
        userId: credentials.userId,
      });
  }

  #cacheKey(credentials: BrowserCredentials): string {
    const cookies = credentials.cookieHeader
      .split(';')
      .map((value) => value.trim())
      .filter((value) => /^(?:sessionid|sessionid_sign|user_id)=/.test(value))
      .sort();
    return createHash('sha256')
      .update(
        JSON.stringify([
          credentials.userId,
          cookies,
          // Cookie sessions remain stable across classroom bearer/CSRF rotations.
          cookies.some((value) => value.startsWith('sessionid='))
            ? null
            : credentials.bearerToken,
        ]),
      )
      .digest('hex');
  }

  async headers(
    environment: BrowserEnvironment,
    lessonId?: string,
  ): Promise<Readonly<Record<string, string>>> {
    const loaded = await this.source.load(environment);
    this.#observeIdentity(environment, loaded);
    const current = this.#credentials.get(environment);
    const sourceWasLoaded = this.#loadedBearerTokens.has(environment);
    const sourceTokenChanged =
      sourceWasLoaded &&
      this.#loadedBearerTokens.get(environment) !== loaded.bearerToken;
    this.#loadedBearerTokens.set(environment, loaded.bearerToken);
    const credentials = {
      cookieHeader: loaded.cookieHeader,
      // Browser navigation can rotate Authorization independently of requests
      // issued by the helper. Adopt genuine source changes, while retaining a
      // newer Set-Auth value until the credential source catches up.
      bearerToken: sourceTokenChanged
        ? loaded.bearerToken
        : current
          ? current.bearerToken
          : loaded.bearerToken,
      userId: loaded.userId,
    };
    this.#credentials.set(environment, credentials);
    this.#headerCheck.getStore()?.();

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      xtbz: 'ykt',
      'x-client': 'h5',
      origin: hostAdapterFor(environment).origin,
      referer: `${hostAdapterFor(environment).origin}/`,
    };
    if (credentials.cookieHeader) headers.cookie = credentials.cookieHeader;
    if (credentials.bearerToken) {
      headers.authorization = `Bearer ${credentials.bearerToken}`;
    }
    if (lessonId) {
      const token = this.lessonToken(lessonId);
      if (token) headers['lesson-token'] = token;
    }
    return headers;
  }

  async captureResponse(
    environment: BrowserEnvironment,
    response: ActiveHttpResponse,
  ): Promise<void> {
    const setAuth = header(response.headers, 'set-auth');
    if (setAuth) {
      const current = this.#credentials.get(environment);
      this.#credentials.set(environment, {
        cookieHeader: current?.cookieHeader ?? '',
        bearerToken: setAuth.replace(/^Bearer\s+/i, ''),
        userId: current?.userId ?? null,
      });
      await this.source.saveBearerToken?.(
        environment,
        setAuth.replace(/^Bearer\s+/i, ''),
      );
    }
    if (response.status === 401 || response.status === 403) {
      const current = this.#credentials.get(environment);
      if (current) {
        this.#credentials.set(environment, {
          ...current,
          bearerToken: null,
        });
      }
      for (const [lessonId, state] of this.#lessonTokens) {
        if (state.environment === environment)
          this.#lessonTokens.delete(lessonId);
      }
      await this.source.saveBearerToken?.(environment, null);
    }
  }

  setLessonToken(
    environment: BrowserEnvironment,
    lessonId: string,
    result: CheckinResult,
  ): void {
    this.#lessonTokens.set(lessonId, { ...result, environment });
  }

  lessonToken(lessonId: string): string | null {
    const state = this.#lessonTokens.get(lessonId);
    if (!state) return null;
    if (state.expiresAt !== null && state.expiresAt <= this.now()) {
      this.#lessonTokens.delete(lessonId);
      return null;
    }
    return state.lessonToken;
  }

  userId(environment: BrowserEnvironment): string | null {
    return this.#identities.get(environment)?.userId ?? null;
  }

  clearLesson(lessonId: string): void {
    this.#lessonTokens.delete(lessonId);
  }

  clear(): void {
    this.#identities.clear();
    this.#credentials.clear();
    this.#loadedBearerTokens.clear();
    this.#lessonTokens.clear();
  }
}

function header(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | null {
  const match = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name,
  );
  return match?.[1] ?? null;
}
