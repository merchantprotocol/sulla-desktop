<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="visible" class="browser-strip" :class="`browser-strip-${presenter.state(session.status)}`">
    <p>
      <b v-if="session.status === 'human_control'">You're in control.</b>
      <b v-else>Needs you:</b>
      {{ presenter.attention(session) }}
    </p>
    <button class="browser-primary-action" type="button" @click="runControlAction">
      {{ presenter.controlAction(session) === 'hand_back' ? 'Hand back to agent' : 'Take over' }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { InlineBrowserCardPresenter } from '../../services/browser/InlineBrowserCardPresenter';
import { InlineBrowserControlActions } from '../../services/browser/InlineBrowserControlActions';
import type { InlineBrowserSessionStore } from '../../services/browser/InlineBrowserSessionStore';
import type { ChatActionToastController } from '../../services/browser/ChatActionToastController';

const props = defineProps<{
  session: InlineBrowserSessionSnapshot;
  store: InlineBrowserSessionStore;
  toastController: ChatActionToastController;
}>();

const presenter = new InlineBrowserCardPresenter();
const actions = new InlineBrowserControlActions(props.store, props.toastController);
const visible = computed(() => props.session.status === 'needs_you' || props.session.status === 'human_control');

async function runControlAction(): Promise<void> {
  await actions.run(props.session.sessionId, presenter.controlAction(props.session));
}
</script>

<style scoped>
.browser-strip {
  --ab-bg: #fff;
  --ab-line: #dfe6ee;
  --ab-text: #1c2630;
  --ab-text2: #55626f;
  --ab-ac: #2b7694;
  --ab-ac-dark: #235f78;
  --ab-warn-fill: #f0a020;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 8px 8px 14px;
  border-top: 1px solid var(--ab-line);
  font-size: 13px;
}
.browser-strip p { flex: 1; min-width: 0; margin: 0; color: var(--ab-text2); }
.browser-strip p b { margin-right: 4px; color: var(--ab-text); font-weight: 500; }
.browser-strip-needs { background: color-mix(in srgb, var(--ab-warn-fill) 10%, var(--ab-bg)); }
.browser-strip-control { background: color-mix(in oklab, var(--ab-ac) 7%, var(--ab-bg)); }
.browser-primary-action { display: inline-flex; flex: none; align-items: center; justify-content: center; min-height: 30px; padding: 0 12px; border: 0; border-radius: 7px; background: var(--ab-ac); color: #fff; cursor: pointer; font: inherit; font-size: 12px; font-weight: 500; white-space: nowrap; }
.browser-primary-action:hover { background: var(--ab-ac-dark); }
.browser-primary-action:focus-visible { outline: 0; box-shadow: 0 0 0 3px color-mix(in oklab, var(--ab-ac) 28%, transparent); }
</style>
