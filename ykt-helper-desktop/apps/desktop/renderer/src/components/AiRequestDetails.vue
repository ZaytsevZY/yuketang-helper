<script setup lang="ts">
import { computed } from 'vue';
import type {
  AiProfileView,
  AiRequestReport,
  ProblemContext,
} from '@ykt/contracts';

const props = defineProps<{
  report?: AiRequestReport;
  profile?: AiProfileView | undefined;
  problem?: ProblemContext | undefined;
  prompt?: string;
  images?: number;
  capture?: boolean;
  followUp?: boolean;
  previousModel?: string | undefined;
}>();

function preview(text: string): string {
  const clean = text
    .replace(/(?:https?:\/\/|data:)[^\s"']+/gi, '[链接已隐藏]')
    .replace(
      /(?:authorization|cookie|api[ _-]?key|token|password|secret|session|set[_-]?auth)[\w-]{0,32}["']?\s*[:=：]\s*[^\r\n]*/gi,
      '[敏感字段已隐藏]',
    )
    .replace(/\b(?:bearer\s+\S+|sk-[\w.-]+)/gi, '[凭据已隐藏]');
  return clean.length > 4000 ? clean.slice(0, 4000) + '…（已截断）' : clean;
}

const corrected = computed(() => {
  const ocr = props.problem?.ocr;
  return (
    ocr?.status === 'ready' && 'corrected' in ocr && ocr.corrected === true
  );
});
const question = computed(() => {
  const problem = props.problem;
  if (!problem) return '';
  if (problem.ocr?.status === 'ready') return preview(problem.ocr.text);
  return preview(
    [
      problem.prompt,
      ...problem.options.map(
        (text, i) => String.fromCharCode(65 + i) + '. ' + text,
      ),
    ].join('\n'),
  );
});
const prompt = computed(() =>
  preview(
    props.prompt?.trim() ||
      (props.problem && !props.followUp ? '分析这道题并给出答案建议。' : ''),
  ),
);
const model = computed(() => {
  const profile = props.profile;
  const vision =
    !corrected.value && (props.images || props.capture) && profile?.visionModel;
  return preview(vision || profile?.model || '待配置');
});
const count = (value?: number | null) =>
  value == null ? '未知' : value.toLocaleString();
</script>

<template>
  <details v-if="report" class="request-details">
    <summary>
      请求详情 ·
      {{
        report.messages
          ? '推理 ' + count(report.modelUsage?.total) + ' Token'
          : '未调用推理模型'
      }}
      · {{ (report.elapsedMs / 1000).toFixed(2) }} 秒
    </summary>
    <div>
      <span v-if="report.messages">
        推理消息 {{ report.messages }} 条 · 图片 {{ report.images }} 张
      </span>
      <span v-if="report.messages">
        输入 {{ count(report.modelUsage?.input) }} · 输出
        {{ count(report.modelUsage?.output) }} Token
      </span>
      <span>
        本次新调用 OCR {{ report.ocrCalls }} 次
        <template v-if="report.ocrCalls">
          · {{ count(report.ocrTokens) }} Token</template
        >
        <template v-if="report.ocrReuse === 'cache'">
          · 已复用 OCR 缓存</template
        >
        <template v-if="report.ocrReuse === 'shared'">
          · 已复用进行中的识别任务</template
        >
      </span>
      <small v-if="report.ocrWaitTimedOut">
        等待 OCR 超时。这里只统计返回前已发起的调用，后台识别仍可能产生费用。
      </small>
      <small v-else>只统计本次发起的模型调用，未返回的用量显示为未知。</small>
    </div>
  </details>
  <details v-else class="request-details">
    <summary>
      发送前预览 · {{ followUp ? '追问' : problem ? '课堂题目' : '自定义问题' }}
    </summary>
    <div>
      <span>预计推理模型 {{ model }}</span>
      <span v-if="corrected"
        >使用人工修订题面，预计仅发送文字，无需再次识别。</span
      >
      <span v-else-if="capture"
        >图片来源为当前网页截图，请确认页面内容可分享。</span
      >
      <span v-else-if="images"
        >图片来源为{{ problem ? '题目所在课件页' : '所选课件页' }}，最多发送
        {{ Math.min(images, 6) }} 张。</span
      >
      <span v-else-if="problem && !followUp"
        >预计使用文字推理。若视觉模型可用，系统可能自动附上题目所在课件页{{
          profile?.visionModel ? '并使用 ' + preview(profile.visionModel) : ''
        }}。</span
      >
      <span v-else>预计使用纯文本推理。</span>
      <span v-if="followUp">
        {{ previousModel ? '上一轮模型 ' + preview(previousModel) + '。' : '' }}
        追问可能携带对话历史及其中的图片，原始题面可能与当前显示不同。
      </span>
      <span v-else-if="problem && !corrected">
        分析时可能使用题目页图片进行 OCR{{
          profile?.ocrModel ? '（' + preview(profile.ocrModel) + '）' : ''
        }}，实际题面以识别结果为准。
      </span>
      <template v-if="question">
        <span>{{
          corrected
            ? '人工修订题面'
            : problem?.ocr?.status === 'ready'
              ? '当前 OCR 题面'
              : '当前课堂题面'
        }}</span>
        <pre>{{ question }}</pre>
      </template>
      <span>提示词</span>
      <pre>{{ prompt || '尚未输入' }}</pre>
      <small>预览会隐藏链接和常见凭据，发送内容仍以原文为准。</small>
    </div>
  </details>
</template>

<style scoped>
.request-details {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 1.6;
  border-radius: 8px;
  background: rgba(88, 130, 168, 0.085);
}
.request-details summary {
  cursor: pointer;
  padding: 6px 9px;
  white-space: normal;
}
.request-details > div {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  padding: 0 9px 8px;
}
.request-details pre {
  margin: 0;
  padding: 5px;
  max-height: 12rem;
  overflow: auto;
  white-space: pre-wrap;
  font: inherit;
  background: rgba(88, 130, 168, 0.08);
}
</style>
