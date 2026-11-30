<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    class="cpane-grip"
    role="separator"
    tabindex="0"
    aria-label="Resize chat"
    aria-orientation="vertical"
    :aria-valuenow="Math.round(ratio)"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerEnd"
    @pointercancel="onPointerEnd"
    @lostpointercapture="dragging = false"
    @keydown="onKeyDown"
  />
</template>

<script setup lang="ts">
import { ref } from 'vue';

import type { ChatPaneSplitGeometry } from '@pkg/pages/chat/services/pane/ChatPaneSplitGeometry';

/**
 * Pointer + keyboard divider. Emits the chat share in percent (see
 * ChatPaneSplitGeometry); the controller clamps it. Recomputed from the live container rect on every
 * move, so resizing the window mid-drag stays consistent.
 */
const props = defineProps<{ ratio: number; container: HTMLElement | null; geometry: ChatPaneSplitGeometry }>();
const emit = defineEmits<{ resize: [ratio: number]; nudge: [delta: number] }>();
const dragging = ref(false);

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  dragging.value = true;
  event.preventDefault();
}

function onPointerMove(event: PointerEvent): void {
  const grip = event.currentTarget as HTMLElement;
  if (!dragging.value || !grip.hasPointerCapture(event.pointerId) || !props.container) return;
  const rect = props.container.getBoundingClientRect();
  const ratio = props.geometry.ratioAt(event.clientX, rect.left, rect.width);
  if (Number.isFinite(ratio)) emit('resize', ratio);
}

function onPointerEnd(event: PointerEvent): void {
  const grip = event.currentTarget as HTMLElement;
  if (grip.hasPointerCapture(event.pointerId)) grip.releasePointerCapture(event.pointerId);
  dragging.value = false;
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  emit('nudge', event.key === 'ArrowRight' ? 2 : -2);
}
</script>

<style scoped>
.cpane-grip { flex: none; width: 5px; background: var(--border-subtle); border-left: 1px solid var(--border-default); cursor: col-resize; touch-action: none; }
.cpane-grip:hover { background: var(--border-focus); }
.cpane-grip:focus-visible { outline: 2px solid var(--accent-primary); }
</style>
