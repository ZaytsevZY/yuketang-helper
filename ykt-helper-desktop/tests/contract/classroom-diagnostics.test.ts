// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref, type App } from 'vue';
import {
  BrowserEnvironment,
  DefaultAppSettings,
  type DesktopApi,
  type LessonCollectionStatus,
} from '@ykt/contracts';
import AssistantPanel from '../../apps/desktop/renderer/src/components/AssistantPanel.vue';

let app: App | undefined;
const originalApi = window.yuketang;
const oldClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = '';
  window.yuketang = originalApi;
  if (oldClipboard) Object.defineProperty(navigator, 'clipboard', oldClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(autoQuestionOcr = true) {
  vi.stubGlobal('BroadcastChannel', undefined);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const writeText = vi.fn(async (_value: string) => {});
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  const current = ref('1812345678901234567');
  const other = '2812345678901234567';
  const environment = BrowserEnvironment.Standard;
  const activeEnvironment = ref<BrowserEnvironment>(environment);
  const status = (lessonId: string): LessonCollectionStatus => ({
    lessonId,
    environment,
    phase: 'network-error',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    socket: 'closed',
    lastMessageAt: Date.now() - 125_000,
    receivedBytes: 0,
    slideCount: 0,
    problemCount: 0,
    detail: 'private-key',
  });
  const host = document.createElement('div');
  document.body.append(host);
  const retry = vi.fn(async () => 1);
  const connect = vi.fn(async () => {});
  window.yuketang = {
    onNetworkEntryAdded: () => () => {},
    onClassroomNotice: () => () => {},
    onLessonCollectionStatusChanged: () => () => {},
    getSettings: async () => ({ ...DefaultAppSettings, autoQuestionOcr }),
    listAiProfiles: async () => [],
    getUser: async () => ({ name: 'private-name' }),
    listLessons: async () =>
      [current.value, other].map((id) => ({
        id,
        status: 'active',
        title: 'private-title',
      })),
    getNetworkSnapshot: async () => ({ entries: [] }),
    getLessonCollectionStatus: async (id: string) => status(id),
    listProblems: async () =>
      ['ready', 'failed', 'running', 'queued', 'unavailable', 'failed'].map(
        (state, i) => ({
          lessonId: i === 5 ? other : '1812345678901234567',
          id: String(i),
          prompt: 'private-question',
          result: ['private-answer'],
          ocr: { status: state, text: 'private-transcription' },
        }),
      ),
    listPresentations: async () => [
      {
        id: 'private-id',
        lessonId: '1812345678901234567',
        slides: [{ imageUrl: 'https://example.com/private-token' }],
      },
      { id: 'other', lessonId: other, slides: [{}, {}, {}] },
    ],
    retryLessonOcr: retry,
    connectLesson: connect,
  } as unknown as DesktopApi;
  app = createApp({
    render: () =>
      h(AssistantPanel, {
        page: 'diagnostics',
        environment: activeEnvironment.value,
        browserUrl:
          activeEnvironment.value === environment
            ? 'https://www.yuketang.cn/lesson/fullscreen/v3/' + current.value
            : `https://${activeEnvironment.value}.yuketang.cn/web`,
        automationOwner: false,
        active: true,
        collapsed: false,
        runtime: undefined,
      }),
  });
  app.mount(host);
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(name),
    )!;
  await vi.waitFor(() => expect(host.textContent).toContain('成功 1'));
  return {
    current,
    other,
    host,
    button,
    confirm,
    writeText,
    retry,
    connect,
    environment,
    activeEnvironment,
  };
}

it('exports only known states, relative time and counts from the selected lesson', async () => {
  const { button, writeText, current, other, host } = await mount();
  button('复制脱敏诊断').click();
  expect(writeText).toHaveBeenCalledWith(
    [
      '系统网络 · 在线',
      '课堂采集 · 已启动',
      'WebSocket · 已断开',
      '最近消息 · 2 分钟前',
      '课件收集 · 网络异常',
      '已收集 · 1 页',
      '自动 OCR · 已开启',
      '题目 OCR · 成功 1 · 排队 1 · 识别中 1 · 失败 1 · 不可用 1',
    ].join('\n'),
  );
  current.value = other;
  await vi.waitFor(() => expect(host.textContent).toContain('已收集3 页'));
  writeText.mockRejectedValueOnce(new Error('private-error'));
  button('复制脱敏诊断').click();
  await vi.waitFor(() => expect(host.textContent).toContain('无法写入剪贴板'));
  expect(host.textContent).not.toContain('private-error');
  expect(writeText.mock.calls[1]?.[0]).toContain(
    '成功 0 · 排队 0 · 识别中 0 · 失败 1',
  );
});

it('requires explicit confirmation and prevents repeated requests while retrying', async () => {
  const { button, confirm, connect, retry, environment, current } =
    await mount();
  button('重试失败 OCR').click();
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('额外 OCR 调用'),
  );
  expect(retry).not.toHaveBeenCalled();
  button('重连课堂').click();
  expect(connect).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  const pending = Promise.withResolvers<number>();
  retry.mockReturnValueOnce(pending.promise);
  const action = button('重试失败 OCR');
  action.click();
  action.click();
  await nextTick();
  expect(action.disabled).toBe(true);
  expect(retry).toHaveBeenCalledExactlyOnceWith(environment, current.value, [
    '1',
  ]);
  pending.resolve(1);
  await vi.waitFor(() => expect(action.disabled).toBe(false));
  button('重连课堂').click();
  expect(connect).toHaveBeenCalledExactlyOnceWith(environment, current.value);
});

it('leaves disabled OCR alone', async () => {
  const { button, retry, confirm } = await mount(false);
  expect(button('重试失败 OCR').disabled).toBe(true);
  button('重试失败 OCR').click();
  expect(retry).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});

it.each([BrowserEnvironment.Pro, BrowserEnvironment.Changjiang])(
  'does not expose the old classroom on the %s home page',
  async (target) => {
    const { activeEnvironment, host, button } = await mount();
    activeEnvironment.value = target;
    await vi.waitFor(() => expect(host.textContent).toContain('打开课堂'));
    expect(host.textContent).not.toContain('成功 1');
    expect(button('重连课堂')).toBeUndefined();
    expect(button('重试失败 OCR')).toBeUndefined();
  },
);
