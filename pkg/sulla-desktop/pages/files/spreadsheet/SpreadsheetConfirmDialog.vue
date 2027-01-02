<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <dialog
    v-if="open"
    ref="dialog"
    class="spreadsheet-confirm-dialog"
    aria-labelledby="spreadsheet-confirm-title"
    aria-describedby="spreadsheet-confirm-message"
    @cancel.prevent="emit('cancel')"
    @click="cancelOnBackdrop"
  >
    <h2 id="spreadsheet-confirm-title">{{ title }}</h2>
    <p id="spreadsheet-confirm-message">{{ message }}</p>
    <footer>
      <button type="button" @click="emit('cancel')">Cancel</button>
      <button type="button" class="spreadsheet-confirm-danger" @click="emit('confirm')">{{ confirmLabel }}</button>
    </footer>
  </dialog>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';

const props = defineProps<{
  open:boolean;
  title:string;
  message:string;
  confirmLabel:string;
}>();
const emit = defineEmits<{
  confirm:[];
  cancel:[];
}>();
const dialog = ref<HTMLDialogElement | null>(null);

watch(() => props.open, async open => {
  if (!open) return;
  await nextTick();
  if (!props.open || !dialog.value || dialog.value.open) return;
  if (typeof dialog.value.showModal === 'function') dialog.value.showModal();
  else dialog.value.setAttribute('open', '');
}, { immediate:true });

function cancelOnBackdrop(event:MouseEvent):void {
  const element = dialog.value;

  if (!element || event.target !== element) return;
  const bounds = element.getBoundingClientRect();

  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) emit('cancel');
}
</script>

<style scoped>
.spreadsheet-confirm-dialog{box-sizing:border-box;width:min(420px,calc(100vw - 32px));max-width:420px;border:1px solid var(--border-default);border-radius:14px;padding:18px;color:var(--text-primary);background:var(--bg-surface);box-shadow:var(--shadow-lg,0 24px 70px rgb(15 23 42 / 25%))}
.spreadsheet-confirm-dialog::backdrop{background:rgb(18 25 36 / 30%);backdrop-filter:blur(4px)}
.spreadsheet-confirm-dialog h2{margin:0;color:var(--text-primary);font-size:16px;font-weight:600;line-height:1.4}
.spreadsheet-confirm-dialog p{margin:10px 0 0;color:var(--text-secondary);font-size:13px;line-height:1.5}
.spreadsheet-confirm-dialog footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;border-top:1px solid var(--border-default);padding-top:12px}
.spreadsheet-confirm-dialog footer button{border:1px solid var(--border-default);border-radius:7px;padding:6px 10px;color:var(--text-primary);background:var(--bg-surface);font-size:12px;cursor:pointer}
.spreadsheet-confirm-dialog footer .spreadsheet-confirm-danger{border-color:color-mix(in srgb,var(--status-error) 35%,transparent);color:color-mix(in srgb,var(--status-error) 75%,var(--text-primary) 25%);background:var(--bg-surface);font-weight:600}
</style>
