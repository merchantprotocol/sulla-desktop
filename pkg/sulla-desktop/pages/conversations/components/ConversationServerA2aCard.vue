<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<script setup lang="ts">
import type { ConversationServerA2aCardViewModel } from '../ConversationServerA2aCardAdapter';

defineProps<{ card: ConversationServerA2aCardViewModel }>();
</script>

<template>
  <div class="conversation-server-a2a-card-wrap">
    <span class="conversation-server-a2a-card__avatar" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="8" width="7" height="8" rx="2" />
        <rect x="14" y="8" width="7" height="8" rx="2" />
        <path d="M10 12h4" />
      </svg>
    </span>
    <article class="conversation-server-a2a-card">
      <header class="conversation-server-a2a-card__header">
        <strong>{{ card.agentName }}</strong>
      </header>
      <p class="conversation-server-a2a-card__body">{{ card.body }}</p>
      <footer class="conversation-server-a2a-card__footer">
        <span
          class="conversation-server-a2a-card__status"
          :class="{ 'conversation-server-a2a-card__status--flagged': card.status === 'Flagged' }"
        >{{ card.status }}</span>
        <small>Attributed by {{ card.attribution }} · {{ card.storageOnlyCaveat }}</small>
      </footer>
    </article>
  </div>
</template>

<style scoped>
.conversation-server-a2a-card-wrap {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: 780px;
  min-width: 0;
}

.conversation-server-a2a-card__avatar {
  display: grid;
  flex: none;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  background: var(--agent-soft, var(--accent-soft));
  color: var(--agent, var(--accent-2));
}

.conversation-server-a2a-card__avatar svg {
  width: 17px;
  height: 17px;
}

.conversation-server-a2a-card {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 700px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--card-solid);
  color: var(--text);
}

.conversation-server-a2a-card__header {
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  background: linear-gradient(90deg, var(--agent-soft, var(--accent-soft)), transparent 80%);
}

.conversation-server-a2a-card__header strong {
  font-size: 13px;
  font-weight: 600;
}

.conversation-server-a2a-card__body {
  margin: 0;
  padding: 9px 12px 10px;
  color: var(--text);
  font-size: 13px;
  line-height: 1.55;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.conversation-server-a2a-card__footer {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 7px;
  padding: 6px 12px;
  border-top: 1px solid var(--line);
  color: var(--muted);
}

.conversation-server-a2a-card__status {
  border-radius: 999px;
  padding: 2px 7px;
  background: var(--accent-soft);
  color: var(--accent-2);
  font-size: 11px;
  font-weight: 600;
}

.conversation-server-a2a-card__status--flagged {
  background: var(--warn-soft);
  color: var(--warn);
}

.conversation-server-a2a-card__footer small {
  font-size: 11px;
}
</style>
