<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Empty-state landing — renders pinned start-page bookmark pills (or the four
  default starter prompts when none are pinned), matched to the approved
  start-page-pills mockup.
-->
<template>
  <div class="empty">
    <div class="empty-inner">
      <div class="e-kicker"><span>Sulla</span></div>
      <h1>What shall we work on?</h1>
      <p class="lede">{{ lede }}</p>
      <div class="suggests" role="group" aria-label="Pinned start-page pills">
        <button
          v-for="pill in pills"
          :key="pill.id"
          class="sug"
          type="button"
          :data-kind="pill.kind"
          :data-fallback="pill.isFallback ? 'true' : undefined"
          :title="pill.tooltip"
          @click="$emit('pick', pill)"
        >
          <span class="sug-icon" aria-hidden="true">
            <svg
              v-if="pill.kind === 'file'"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <rect x="3" y="3" width="7" height="9" rx="1.5" />
              <rect x="14" y="3" width="7" height="5" rx="1.5" />
              <rect x="14" y="12" width="7" height="9" rx="1.5" />
              <rect x="3" y="16" width="7" height="5" rx="1.5" />
            </svg>
            <svg
              v-else-if="pill.kind === 'url'"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M3.6 9h16.8M3.6 15h16.8" />
              <path d="M11.5 3a15 15 0 0 0 0 18M12.5 3a15 15 0 0 1 0 18" />
            </svg>
            <svg
              v-else-if="pill.kind === 'artifact'"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="8" y1="13" x2="16" y2="13" />
              <line x1="8" y1="17" x2="13" y2="17" />
            </svg>
            <svg
              v-else
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </span>
          <span class="sug-label">{{ pill.title }}</span>
          <span v-if="pill.kind !== 'prompt'" class="sug-ext" aria-hidden="true">
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <line x1="7" y1="17" x2="17" y2="7" />
              <polyline points="7 7 17 7 17 17" />
            </svg>
          </span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { StartPagePill } from './StartPagePillResolver';

const props = defineProps<{
  pills: readonly StartPagePill[];
}>();

defineEmits<{
  (e: 'pick', pill: StartPagePill): void;
}>();

const isFallback = computed(() => props.pills.length > 0 && props.pills.every(pill => pill.isFallback));
const lede = computed(() => (
  isFallback.value
    ? 'Start a conversation below, or pin any bookmark to keep dashboards and prompts one click away.'
    : 'Launch a pinned dashboard in a full-width tab, or start a conversation right here.'
));
</script>

<style scoped>
.empty {
  position: absolute;
  inset: 0;
  z-index: 6;
  overflow-y: auto;
  overflow-x: hidden;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 48px 24px 196px;
  box-sizing: border-box;
}

.empty-inner {
  width: 100%;
  max-width: 680px;
  margin: auto 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
}

.e-kicker {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 14px;
  display: inline-flex;
  align-items: center;
  gap: 14px;
}

.e-kicker::before,
.e-kicker::after {
  content: "";
  width: 34px;
  height: 1px;
  background: var(--border-default);
}

h1 {
  font-family: var(--font-display);
  font-style: italic;
  font-size: clamp(28px, 3.4vw, 38px);
  font-weight: 400;
  color: var(--text-primary);
  margin: 0;
  letter-spacing: -0.02em;
  line-height: 1.15;
}

.lede {
  margin: 10px 0 0;
  max-width: 44ch;
  font-family: var(--font-body);
  font-size: 14.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

.suggests {
  margin-top: 28px;
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}

.sug {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 36px;
  max-width: min(296px, 100%);
  min-width: 0;
  padding: 0 14px 0 11px;
  border-radius: 999px;
  border: 1px solid var(--nx-hair-strong, var(--border-default));
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: var(--font-body);
  font-style: normal;
  font-size: 13px;
  font-weight: 400;
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--shadow-sm, 0 1px 2px rgba(26, 35, 50, 0.04));
  transition:
    border-color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 160ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 160ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 120ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sug:hover {
  border-color: var(--primary-btn-bg, var(--accent));
  background: color-mix(in srgb, var(--primary-btn-bg, var(--accent)) 12%, var(--bg-surface));
  box-shadow: var(--shadow-md, 0 6px 18px rgba(26, 35, 50, 0.07));
  transform: translateY(-1px);
}

.sug:active {
  transform: scale(0.97);
}

.sug:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2.5px var(--ring-color, color-mix(in srgb, var(--primary-btn-bg, var(--accent)) 36%, transparent));
}

.sug-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--text-muted);
  transition: color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sug[data-kind="file"] .sug-icon {
  color: var(--primary-btn-bg, var(--accent));
}

.sug:hover .sug-icon {
  color: var(--primary-btn-bg, var(--accent));
}

.sug-label {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sug-ext {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-left: -2px;
  color: var(--text-muted);
  opacity: 0.45;
  transition:
    opacity 160ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 160ms cubic-bezier(0.22, 1, 0.36, 1),
    color 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

.sug:hover .sug-ext {
  opacity: 0.95;
  color: var(--primary-btn-bg, var(--accent));
  transform: translate(1px, -1px);
}

@media (max-width: 600px) {
  .empty {
    padding: 52px 16px 180px;
  }

  h1 {
    font-size: clamp(24px, 7vw, 32px);
  }

  .suggests {
    margin-top: 22px;
    gap: 7px;
  }

  .sug {
    max-width: 100%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .sug,
  .sug-icon,
  .sug-ext {
    transition: none;
  }

  .sug:hover,
  .sug:active,
  .sug:hover .sug-ext {
    transform: none;
  }
}
</style>
