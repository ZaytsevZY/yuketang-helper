<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import type {
  BrowserEnvironment,
  LessonCollectionStatus,
  Presentation,
  ProblemContext,
} from '@ykt/contracts';

const props = defineProps<{
  environment: BrowserEnvironment;
  lessonId: string;
  titleText: string;
  collection: LessonCollectionStatus | null;
  presentations: readonly Presentation[];
  problems: readonly ProblemContext[];
  autoOcr: boolean;
  connecting: boolean;
  now: number;
}>();
const emit = defineEmits<{ reconnect: []; sync: []; classroom: [] }>();
const retrying = ref(false);
const feedback = ref('');
const online = ref(navigator.onLine);
function updateNetwork() {
  online.value = navigator.onLine;
}
window.addEventListener('online', updateNetwork);
window.addEventListener('offline', updateNetwork);
onUnmounted(() => {
  window.removeEventListener('online', updateNetwork);
  window.removeEventListener('offline', updateNetwork);
});

const phases = new Map<LessonCollectionStatus['phase'], string>([
  ['waiting', '等待课件'],
  ['requesting', '请求中'],
  ['receiving', '接收中'],
  ['parsing', '解析中'],
  ['ready', '已就绪'],
  ['network-error', '网络异常'],
  ['response-error', '接口异常'],
  ['format-error', '格式异常'],
]);
const ocr = computed(() => {
  const counts = { ready: 0, queued: 0, running: 0, failed: 0, unavailable: 0 };
  for (const problem of props.problems) {
    if (problem.lessonId !== props.lessonId) continue;
    const state = problem.ocr?.status;
    if (state && Object.hasOwn(counts, state)) counts[state]++;
  }
  return counts;
});
const pages = computed(() =>
  props.presentations.reduce(
    (total, deck) =>
      deck.lessonId === props.lessonId ? total + deck.slides.length : total,
    0,
  ),
);

function elapsed(time: number | null | undefined) {
  if (time == null || !Number.isFinite(time) || time < 0 || time > props.now)
    return '暂无记录';
  const seconds = Math.floor((props.now - time) / 1000);
  if (seconds < 60) return seconds + ' 秒前';
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟前';
  if (seconds < 86400) return Math.floor(seconds / 3600) + ' 小时前';
  return '一天前或更早';
}

// Clipboard allowlist. Only fixed labels, relative time and locally derived
// counts belong here. Never copy raw statuses, details, logs or page text.
const rows = computed(() => {
  const status = props.collection;
  const count = ocr.value;
  return [
    ['系统网络', online.value ? '在线' : '离线'],
    ['课堂采集', props.connecting ? '连接中' : status ? '已启动' : '未启动'],
    [
      'WebSocket',
      status?.socket === 'observed'
        ? '已观测到连接'
        : status?.socket === 'closed'
          ? '已断开'
          : '未观测到',
    ],
    ['最近消息', elapsed(status?.lastMessageAt)],
    ['课件收集', status ? (phases.get(status.phase) ?? '未知') : '未启动'],
    ['已收集', pages.value + ' 页'],
    ['自动 OCR', props.autoOcr ? '已开启' : '已关闭'],
    [
      '题目 OCR',
      `成功 ${count.ready} · 排队 ${count.queued} · 识别中 ${count.running} · 失败 ${count.failed} · 不可用 ${count.unavailable}`,
    ],
  ];
});
const busy = computed(() => props.connecting || retrying.value);
const canRetry = computed(
  () =>
    !busy.value && props.collection && props.autoOcr && ocr.value.failed > 0,
);

async function copy() {
  try {
    await navigator.clipboard.writeText(
      rows.value.map((row) => row.join(' · ')).join('\n'),
    );
    feedback.value = '已复制脱敏诊断。';
  } catch {
    feedback.value = '无法写入剪贴板，请检查权限。';
  }
}

function reconnect() {
  if (busy.value || !props.lessonId) return;
  if (
    props.autoOcr &&
    !window.confirm(
      '重连会重新打开官方课堂，自动 OCR 可能产生额外调用。是否继续？',
    )
  )
    return;
  feedback.value = '';
  emit('reconnect');
}

async function retry() {
  if (!canRetry.value) return;
  const { lessonId, environment } = props;
  const failedIds = new Set(
    props.problems
      .filter((p) => p.lessonId === lessonId && p.ocr?.status === 'failed')
      .map((p) => p.id),
  );
  if (!failedIds.size) return;
  if (
    !window.confirm(
      `重试本课堂失败的 ${failedIds.size} 道题会产生额外 OCR 调用，可能计费。是否继续？`,
    )
  )
    return;
  retrying.value = true;
  try {
    const count = await window.yuketang.retryLessonOcr(environment, lessonId, [
      ...failedIds,
    ]);
    feedback.value = count
      ? `已请求重试 ${count} 道题。`
      : '暂无可重试的失败项。';
    emit('sync');
  } catch {
    feedback.value = '无法重试，请检查课堂连接及自动 OCR 设置。';
  } finally {
    retrying.value = false;
  }
}
</script>

<template>
  <section class="connection" aria-label="课堂连接诊断">
    <h3>课堂连接诊断</h3>
    <template v-if="lessonId">
      <p v-if="titleText">{{ titleText }}</p>
      <dl>
        <div v-for="[label, value] in rows" :key="label">
          <dt>{{ label }}</dt>
          <dd>{{ value }}</dd>
        </div>
      </dl>
      <div class="actions">
        <button type="button" :disabled="busy" @click="reconnect">
          {{ connecting ? '连接中' : '重连课堂' }}
        </button>
        <button type="button" :disabled="!canRetry" @click="retry">
          {{ retrying ? '请求中' : '重试失败 OCR' }}
        </button>
        <button type="button" @click="copy">复制脱敏诊断</button>
      </div>
      <p v-if="ocr.failed && !autoOcr">请在设置中开启自动 OCR 后再重试。</p>
      <p>仅复制连接状态、相对时间和统计数量。</p>
      <p v-if="feedback" role="status">{{ feedback }}</p>
    </template>
    <template v-else>
      <p>请先在“课堂”页连接课堂。</p>
      <button type="button" @click="emit('classroom')">打开课堂</button>
    </template>
  </section>
</template>

<style scoped>
.connection {
  display: grid;
  gap: 8px;
  margin-bottom: 16px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
h3,
p,
dl,
dd {
  margin: 0;
}
dl > div {
  display: grid;
  grid-template-columns: 78px minmax(0, 1fr);
  gap: 8px;
  padding: 5px 0;
  border-top: 1px solid var(--line);
}
dt,
p {
  color: var(--text-muted);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
button {
  min-height: 30px;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  font: inherit;
  color: var(--text);
  background: var(--surface);
  cursor: pointer;
}
button:enabled:hover {
  background: var(--green-soft);
}
button:disabled {
  color: var(--text-muted);
  cursor: not-allowed;
}
</style>
