import { BrowserEnvironment } from '@ykt/contracts';
import { expect, it, vi } from 'vitest';
import { BrowserLessonCollector } from './browser-lesson-collector.js';

it('samples inbound frames before deduplication without extra status events', async () => {
  const collector = new BrowserLessonCollector();
  const delivered = vi.fn();
  const changed = vi.fn();
  const watch = (environment: BrowserEnvironment) =>
    collector.watchLesson(environment, 'A', null, delivered);
  const status = () => collector.getCollectionStatus('A');
  const send = (requestId: string, lessonid: string) =>
    collector.observeWebSocket({
      requestId,
      direction: 'sent',
      payload: JSON.stringify({ op: 'hello', lessonid }),
    });
  const receive = (requestId: string, payload: string) =>
    collector.observeWebSocket({ requestId, direction: 'received', payload });
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    watch(BrowserEnvironment.Standard);
    collector.onCollectionStatusChanged(changed);
    expect(status()).toMatchObject({ socket: 'unknown', lastMessageAt: null });
    await send('first', 'A');
    await send('second', 'A');
    expect(status()).toMatchObject({ socket: 'observed', lastMessageAt: null });
    await receive('other', '{}');
    expect(status()?.lastMessageAt).toBeNull();
    await receive('first', '{}');
    expect(status()?.lastMessageAt).toBe(1000);
    now.mockReturnValue(2000);
    await receive('first', '{}');
    expect(delivered).toHaveBeenCalledOnce();
    expect(status()?.lastMessageAt).toBe(2000);
    now.mockReturnValue(3000);
    await receive('second', 'ping');
    expect(status()?.lastMessageAt).toBe(3000);
    await collector.observeWebSocket({
      direction: 'closed',
      requestId: 'first',
      payload: null,
    });
    expect(status()?.socket).toBe('observed');
    await send('second', 'unwatched');
    now.mockReturnValue(4000);
    await receive('second', 'ping');
    expect(status()).toMatchObject({ socket: 'closed', lastMessageAt: 3000 });
    expect(changed).not.toHaveBeenCalled();
    await send('first', 'A');
    watch(BrowserEnvironment.Standard);
    expect(status()).toMatchObject({ socket: 'observed', lastMessageAt: 3000 });
    watch(BrowserEnvironment.Pro);
    await receive('first', 'ping');
    expect(status()).toMatchObject({ socket: 'unknown', lastMessageAt: null });
    collector.unwatchLesson('A');
    expect(status()).toBeNull();
  } finally {
    now.mockRestore();
  }
});
