<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section
    class="wy"
    aria-label="Waiting on you"
  >
    <h3 class="wy-sec">
      Waiting on you <span class="wy-n">{{ items.length }}</span>
    </h3>
    <ul class="wy-list">
      <li
      v-for="item in items"
        :key="item.id"
        class="wy-i"
      >
        <div class="wy-content">
          <div class="wy-k">
            {{ kindOf(item) }}<span class="wy-age">{{ ageOf(item.createdAt) }}</span>
          </div>
          <b class="wy-t">{{ titleOf(item) }}</b>
          <span v-if="detailOf(item)" class="wy-m">{{ detailOf(item) }}</span>
        </div>
        <button
          type="button"
          class="wy-jump"
          :aria-label="`View ${titleOf(item)} in the chat`"
          @click="jump(item)"
        >
          View in chat
        </button>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { inject } from 'vue';

import { activityAge } from '../../messages/threadActivity';
import { TaskAsks } from '../../messages/taskAsk';
import type { ToolApprovalMessage, ToolQuestionMessage } from '../../models/Message';
import type { InlineBrowserNeedsYouItem } from '../../services/InlineBrowserNeedsYouInbox';
import { INLINE_BROWSER_PANE_ACTION_KEY } from '../../services/InlineBrowserPaneAction';

type Waiting = ToolQuestionMessage | ToolApprovalMessage | InlineBrowserNeedsYouItem;

const props = defineProps<{ items: readonly Waiting[]; now: number }>();
const browserPaneAction = inject(INLINE_BROWSER_PANE_ACTION_KEY, undefined);

function kindOf(message: Waiting): string {
  if (isBrowser(message)) return 'Browser';
  if (message.kind === 'tool_approval') return 'Approval';
  return TaskAsks.isTask(message) ? 'Task' : 'Question';
}

function titleOf(message: Waiting): string {
  if (isBrowser(message)) return message.title;
  if (message.kind === 'tool_approval') return message.reason || 'Approve a command';
  if (TaskAsks.isTask(message)) return TaskAsks.title(message);
  const first = message.questions[0];
  return message.questions.length > 1 ? `${ message.questions.length } questions` : (first?.header || first?.question || 'A question');
}

function detailOf(message: Waiting): string {
  if (isBrowser(message)) return message.detail;
  if (message.kind === 'tool_approval') return message.command;
  const first = message.questions[0];
  return first && titleOf(message) !== first.question ? first.question : '';
}

function ageOf(at: number): string {
  return Number.isFinite(at) ? activityAge(Math.max(0, props.now - at)) : '';
}

function jump(message: Waiting): void {
  if (isBrowser(message) && message.executionThreadId !== message.rootThreadId) {
    void browserPaneAction?.openSession(message.sessionId);
    return;
  }
  const messageId = isBrowser(message) ? `inline-browser:${ message.sessionId }` : message.id;
  window.dispatchEvent(new CustomEvent('chat:jump-to-message', { detail: { messageId } }));
}

function isBrowser(message: Waiting): message is InlineBrowserNeedsYouItem {
  return 'kind' in message && message.kind === 'inline-browser';
}
</script>

<style scoped>
.wy { margin: 0 0 14px; }
.wy-sec { display: flex; align-items: center; gap: 6px; margin: 0 2px 6px; color: var(--status-warning); font: 700 11px var(--font-body); letter-spacing: .1em; text-transform: uppercase; }
.wy-n { display: inline-grid; place-items: center; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px; background: var(--status-warning); color: var(--bg-page); font: 700 10px/1 var(--font-body); letter-spacing: 0; }
.wy-list { margin: 0; padding: 0; list-style: none; overflow: hidden; border: 1px solid color-mix(in srgb, var(--status-warning) 45%, var(--border-default)); border-radius: 12px; background: color-mix(in srgb, var(--status-warning) 6%, var(--bg-page)); }
.wy-i { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 8px 10px; }
.wy-i + .wy-i { border-top: 1px solid color-mix(in srgb, var(--status-warning) 20%, var(--border-default)); }
.wy-content { display: grid; flex: 1 1 180px; gap: 2px; min-width: 0; }
.wy-k { display: flex; align-items: center; color: var(--status-warning); font: 600 10.5px var(--font-mono); letter-spacing: .06em; text-transform: uppercase; }
.wy-age { margin-left: auto; color: var(--text-secondary); font-weight: 500; letter-spacing: 0; text-transform: none; }
.wy-t { overflow: hidden; color: var(--text-primary); font-size: 12.5px; text-overflow: ellipsis; white-space: nowrap; }
.wy-m { overflow: hidden; color: var(--text-secondary); font-size: 11.5px; text-overflow: ellipsis; white-space: nowrap; }
.wy-jump { flex: none; border: 1px solid var(--border-strong); border-radius: 7px; padding: 5px 8px; background: transparent; color: var(--text-secondary); font: 600 11px var(--font-body); cursor: pointer; }
.wy-jump:hover { color: var(--text-primary); border-color: var(--accent); }
.wy-jump:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>
