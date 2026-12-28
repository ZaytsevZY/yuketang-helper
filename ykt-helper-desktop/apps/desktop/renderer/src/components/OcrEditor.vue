<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import {
  ProblemType,
  type EditProblemOcrInput,
  type ProblemContext,
} from '@ykt/contracts';
import {
  loadAssignmentMath,
  renderText,
  type MathBundle,
} from '../assignment-body';

const props = defineProps<{
  problem: ProblemContext;
  image: string | null;
  save: (input: EditProblemOcrInput) => Promise<void>;
}>();
const open = ref(false);
const busy = ref(false);
const zoom = ref(100);
const failed = ref(false);
const prompt = ref('');
const options = ref<{ key: string; text: string }[]>([]);
const error = ref('');
const math = shallowRef<MathBundle | null>(null);
const choice = computed(() => {
  const type = props.problem.type;
  return (
    type === ProblemType.SingleChoice ||
    type === ProblemType.MultipleChoice ||
    type === ProblemType.Poll
  );
});
const original = computed(
  () => props.problem.ocr?.originalText ?? props.problem.ocr?.text,
);

function addOption(text = '') {
  options.value.push({
    key: String.fromCharCode(65 + options.value.length),
    text,
  });
}
function toggle() {
  open.value = !open.value;
  if (!open.value) return;
  const p = props.problem;
  const ocr = p.ocr?.status === 'ready' ? p.ocr : undefined;
  prompt.value = ocr?.prompt || (p.prompt === '题目内容' ? '' : p.prompt);
  options.value = [];
  if (choice.value) {
    const recognized = ocr?.options;
    const count = p.options.length || recognized?.length || 2;
    for (let index = 0; index < Math.min(count, 26); index++) {
      const key = String.fromCharCode(65 + index);
      addOption(
        recognized?.find((item) => item.key === key)?.text ??
          (p.optionMappingIssue ? '' : p.options[index]),
      );
    }
  }
  error.value = '';
  failed.value = false;
  zoom.value = 100;
  void loadAssignmentMath().then((bundle) => {
    math.value = bundle;
  });
}
const preview = computed(() => {
  const lines = [
    prompt.value,
    ...options.value.map((item) => item.key + '. ' + item.text),
  ];
  return (
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; font-src data:"><style>body{white-space:pre-wrap;overflow-wrap:anywhere;color:#253731;font-size:14px;line-height:1.6}' +
    (math.value?.css ?? '') +
    '</style>' +
    lines.map((line) => renderText(line, math.value)).join('\n')
  );
});
async function apply(restore = false) {
  const p = props.problem;
  if (busy.value || !p.ocrRevision) return;
  busy.value = true;
  error.value = '';
  try {
    await props.save({
      lessonId: p.lessonId,
      problemId: p.id,
      revision: p.ocrRevision,
      correction: restore
        ? null
        : {
            prompt: prompt.value,
            options: options.value.map(({ key, text }) => ({ key, text })),
          },
    });
    open.value = false;
  } catch (e) {
    error.value = e instanceof Error ? e.message : '修订失败，请重试。';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="ocr-editor">
    <button
      type="button"
      :aria-expanded="open"
      :disabled="busy"
      @click="toggle"
    >
      {{ open ? '收起修订' : '核对原图与修订 OCR' }}
    </button>
    <template v-if="open">
      <template v-if="image && !failed">
        <label
          >原图缩放 {{ zoom }}%
          <input
            v-model.number="zoom"
            type="range"
            min="100"
            max="400"
            step="25"
          />
        </label>
        <div class="viewport">
          <img
            :src="image"
            alt="题目原图"
            referrerpolicy="no-referrer"
            :style="{ width: zoom + '%' }"
            @error="failed = true"
          />
        </div>
      </template>
      <small v-else>原图不可用，仍可手工修订。</small>
      <details v-if="original">
        <summary>原始 OCR</summary>
        <div class="raw">{{ original }}</div>
      </details>
      <label
        >题干<textarea
          v-model="prompt"
          rows="4"
          maxlength="32000"
          :disabled="busy"
        ></textarea>
      </label>
      <label v-for="item in options" :key="item.key"
        >选项 {{ item.key }}
        <textarea
          v-model="item.text"
          rows="2"
          maxlength="32000"
          :disabled="busy"
        ></textarea>
      </label>
      <div v-if="choice && !problem.options.length" class="tools">
        <button
          type="button"
          :disabled="busy || options.length >= 26"
          @click="addOption()"
        >
          增加选项
        </button>
        <button
          type="button"
          :disabled="busy || options.length <= 2"
          @click="options.pop()"
        >
          删除末项
        </button>
      </div>
      <small>用 $...$ 或 $$...$$ 预览公式。请对照原图逐项核对字母。</small>
      <iframe title="题面公式预览" sandbox="" :srcdoc="preview"></iframe>
      <small
        >修订仅在本次运行生效。保存或恢复后，旧建议失效，请重新分析。</small
      >
      <div class="tools">
        <button
          type="button"
          :disabled="
            busy || !prompt.trim() || options.some((item) => !item.text.trim())
          "
          @click="apply()"
        >
          保存修订
        </button>
        <button
          v-if="problem.ocr?.corrected"
          type="button"
          :disabled="busy"
          @click="apply(true)"
        >
          恢复原题面
        </button>
      </div>
      <small v-if="error" role="alert">{{ error }}</small>
    </template>
  </section>
</template>

<style scoped>
.ocr-editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.tools {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
input,
textarea,
iframe {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin: 0;
}
textarea {
  resize: vertical;
}
textarea,
iframe {
  border: 1px solid #cedcd6;
  border-radius: 6px;
  padding: 6px;
}
iframe {
  background: white;
}
.raw {
  white-space: pre-wrap;
}
.viewport {
  overflow: auto;
  max-height: 42vh;
}
img {
  display: block;
  max-width: none;
}
</style>
