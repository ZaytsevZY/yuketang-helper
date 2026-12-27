// @vitest-environment jsdom
import { createApp } from 'vue';
import { expect, it } from 'vitest';
import AiRequestDetails from '../../apps/desktop/renderer/src/components/AiRequestDetails.vue';

function render(props: Record<string, unknown>) {
  const host = document.createElement('div');
  const app = createApp(AiRequestDetails, props);
  try {
    app.mount(host);
    expect(host.querySelector('details')?.open).toBe(false);
    expect(host.querySelector('img, a, script')).toBeNull();
    return host.textContent;
  } finally {
    app.unmount();
  }
}

it('previews only the question and prompt, hiding credentials and image data', () => {
  const text = render({
    profile: {
      visionModel: 'vision',
      baseUrl: 'PRIVATE-ENDPOINT',
      ocrModel: 'ocr',
    },
    problem: {
      prompt: 'PRIVATE-OLD',
      options: ['PRIVATE-OPTION'],
      result: ['PRIVATE-ANSWER'],
      ocr: { status: 'ready', text: '新题面\nhttps://PRIVATE-IMAGE.invalid' },
    },
    images: 1,
    prompt:
      '请解释<img src=x>\nAuthorization: Bearer PRIVATE-KEY\ndata:image/png;base64,PRIVATE-DATA\napi_key=PRIVATE-OTHER',
  });
  expect(text).toContain('新题面');
  expect(text).toContain('请解释<img src=x>');
  expect(text).toContain('题目所在课件页');
  expect(text).toContain('vision');
  expect(text).not.toContain('PRIVATE-');
});

it.each([
  'Set-Auth: PRIVATE-TICKET',
  'session=PRIVATE-SESSION',
  '{"cookieHeader":"PRIVATE-COOKIE"}',
  'api_key:\n  PRIVATE-KEY',
  'accessToken: PRIVATE-TOKEN',
])('hides sensitive fields in both question and prompt (%s)', (field) => {
  const text = render({
    problem: { prompt: field, options: [] },
    prompt: '说明\n' + field,
  });
  expect(text).toContain('说明');
  expect(text).not.toContain('PRIVATE-');
});

it('shows the default prompt, alternatives and screenshot warning when relevant', () => {
  const text = render({ problem: { prompt: '题干', options: ['甲', '乙'] } });
  expect(text).toContain('B. 乙');
  expect(text).toContain('分析这道题并给出答案建议。');
  expect(render({ capture: true, prompt: '解释' })).toContain('当前网页截图');
  expect(render({ followUp: true, prompt: '继续' })).toContain('对话历史');
});

it('previews corrected text separately from an automatically attached slide', () => {
  const profile = { model: 'text-model', visionModel: 'vision-model' };
  const problem = { prompt: '题干', options: [] };
  const first = render({ profile, problem });
  expect(first).toContain('自动附上');
  expect(first).toContain('vision-model');
  const revised = render({
    profile,
    problem: {
      ...problem,
      ocr: { status: 'ready', corrected: true, text: '新题面' },
    },
  });
  expect(revised).toContain('人工修订题面');
  expect(revised).toContain('text-model');
  expect(revised).not.toMatch(/自动附上|vision-model/);
  const followUp = render({
    profile,
    problem,
    images: 1,
    followUp: true,
    previousModel: 'previous',
  });
  expect(followUp).toContain('上一轮模型 previous');
  expect(followUp).toContain('对话历史及其中的图片');
});

it('distinguishes missing usage from zero and cached OCR from shared OCR', () => {
  const report = {
    elapsedMs: 1230,
    images: 2,
    messages: 4,
    modelUsage: { input: 0, output: null, total: null },
    ocrCalls: 0,
    ocrReuse: 'cache',
  };
  const text = render({ report });
  expect(text).toContain('推理 未知 Token');
  expect(text).toContain('输入 0');
  expect(text).toContain('图片 2 张');
  expect(text).toContain('1.23 秒');
  expect(text).toContain('已复用 OCR 缓存');
  expect(
    render({ report: { ...report, ocrReuse: null, ocrWaitTimedOut: true } }),
  ).toContain('后台识别仍可能产生费用');
  expect(render({ report: { ...report, ocrReuse: 'shared' } })).toContain(
    '进行中的识别任务',
  );
});
