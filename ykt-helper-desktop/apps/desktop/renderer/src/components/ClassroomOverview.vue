<script setup lang="ts">
import { computed } from 'vue';
import type { Lesson, ProblemContext } from '@ykt/contracts';
import {
  displayStatus,
  remainingTime,
  summarizeClassroom,
} from '../classroom-overview';

const props = defineProps<{
  lesson: Lesson;
  problems: readonly ProblemContext[];
  now: number;
  typeLabel: (type: ProblemContext['type']) => string;
}>();
const emit = defineEmits<{ select: [problem: ProblemContext] }>();
const summary = computed(() =>
  summarizeClassroom(props.lesson, props.problems, props.now),
);
const labels = {
  available: '待作答',
  answered: '已作答',
  locked: '未开放',
  expired: '已截止',
};

function select(problem: ProblemContext) {
  // A click can land between two ticks of the shared clock.
  if (
    displayStatus(problem, props.lesson, Date.now()) === 'available' &&
    summary.value.pending.some((item) => item.problem === problem)
  )
    emit('select', problem);
}
</script>

<template>
  <section class="overview" aria-label="课堂总览">
    <header>
      <h3>课堂总览</h3>
      <span>共 {{ summary.total }} 题</span>
    </header>
    <p v-if="!summary.total">尚未读取到题目</p>
    <template v-else>
      <dl>
        <div v-for="(label, status) in labels" :key="status">
          <dt>{{ label }}</dt>
          <dd>{{ summary.counts[status] }}</dd>
        </div>
      </dl>
      <template v-if="summary.pending.length">
        <div class="headings"><span>待答题目</span><span>剩余时间</span></div>
        <ul aria-label="按截止时间排序的待答题目">
          <li
            v-for="{ problem, index, end } in summary.pending"
            :key="problem.id"
          >
            <button type="button" @click="select(problem)">
              <span>第 {{ index }} 题 · {{ typeLabel(problem.type) }}</span>
              <span :class="{ urgent: end - now <= 60_000 }">{{
                remainingTime(problem.deadlineAt, now)
              }}</span>
            </button>
          </li>
        </ul>
      </template>
      <p v-else>当前没有待答题目</p>
    </template>
  </section>
</template>

<style scoped>
.overview {
  margin-top: 14px;
  border-top: 1px solid var(--line-strong);
  padding-top: 12px;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
header,
.headings,
button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 8px;
}
header span,
dt,
p,
.headings {
  color: var(--text-muted);
}
h3,
p,
dd,
ul {
  margin: 0;
}
h3 {
  font-size: inherit;
}
dl {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 10px 4px;
  border-radius: 6px;
  background: var(--surface-subtle);
  text-align: center;
  margin: 10px 0;
}
dd {
  margin-top: 4px;
  font-size: 17px;
  font-weight: 650;
}
dl div:first-child dd {
  color: var(--green-strong);
}
p {
  margin-top: 8px;
}
ul {
  list-style: none;
  max-height: 10.5em;
  overflow: auto;
  padding: 0;
}
.headings {
  margin-bottom: 4px;
}
li + li {
  border-top: 1px solid var(--line);
}
button {
  width: 100%;
  min-height: 34px;
  padding: 7px 4px;
  border: 0;
  border-radius: 4px;
  color: var(--text);
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}
button:hover,
button:focus-visible {
  background: var(--green-soft);
}
button:focus-visible {
  outline: 2px solid var(--green);
  outline-offset: -2px;
}
button span:last-child {
  margin-left: auto;
  font-weight: 600;
}
.urgent {
  color: var(--amber);
}
</style>
