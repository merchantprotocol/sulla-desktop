<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <Teleport to="body">
    <div v-if="open" class="database-name-dialog-backdrop" @click.self="emit('cancel')">
      <section class="database-name-dialog" role="dialog" aria-modal="true" :aria-label="title" @keydown.esc.stop.prevent="emit('cancel')">
        <header class="database-name-dialog-header">
          <div>
            <span class="database-name-eyebrow">NAME</span>
            <h2>{{ title }}</h2>
          </div>
          <button type="button" aria-label="Cancel" @click="emit('cancel')">×</button>
        </header>
        <form @submit.prevent="submit">
          <label class="database-name-field">
            <span>Name</span>
            <input ref="nameInput" v-model="draftName" maxlength="120" autocomplete="off" />
          </label>
          <footer>
            <button type="button" @click="emit('cancel')">Cancel</button>
            <button type="submit" class="database-name-primary" :disabled="!draftName.trim()">OK</button>
          </footer>
        </form>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';

const props = defineProps<{
  open:boolean;
  title:string;
  initialName:string;
}>();
const emit = defineEmits<{
  confirm:[name:string];
  cancel:[];
}>();
const nameInput = ref<HTMLInputElement | null>(null);
const draftName = ref('');

watch(() => [props.open, props.initialName] as const, async ([open, initialName]) => {
  if (!open) return;
  draftName.value = initialName;
  await nextTick();
  nameInput.value?.focus({ preventScroll:true });
  nameInput.value?.select();
}, { immediate:true });

function submit():void {
  const name = draftName.value.trim();
  if (name) emit('confirm', name);
}
</script>

<style scoped>
.database-name-dialog-backdrop{position:fixed;z-index:1100;inset:0;display:grid;place-items:center;padding:16px;background:rgb(18 25 36 / 30%);backdrop-filter:blur(4px)}
.database-name-dialog{box-sizing:border-box;width:min(420px,100%);border:1px solid var(--border-default);border-radius:14px;padding:18px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 24px 70px rgb(15 23 42 / 25%))}
.database-name-dialog-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px}
.database-name-dialog-header h2{margin:5px 0 0;color:var(--text-primary);font-size:18px;font-weight:600}
.database-name-eyebrow{color:var(--text-secondary);font-size:10px;font-weight:700;letter-spacing:.13em}
.database-name-dialog-header>button,.database-name-dialog footer button{border:1px solid var(--border-default);border-radius:7px;padding:6px 10px;color:var(--text-primary);background:var(--bg-surface);font-size:12px;cursor:pointer}
.database-name-dialog-header>button{padding:3px 9px;color:var(--text-secondary);font-size:20px}
.database-name-field{display:flex;flex-direction:column;gap:6px;color:var(--text-secondary);font-size:12px}
.database-name-field input{box-sizing:border-box;width:100%;border:1px solid var(--border-default);border-radius:7px;padding:8px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.database-name-field input:focus{outline:2px solid var(--border-focus);outline-offset:1px}
.database-name-dialog footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;border-top:1px solid var(--border-default);padding-top:12px}
.database-name-dialog footer .database-name-primary{border-color:var(--accent-primary);color:var(--text-on-accent,white);background:var(--accent-primary);font-weight:600}
.database-name-dialog footer .database-name-primary:disabled{opacity:.5;cursor:not-allowed}
@media(max-width:650px){.database-name-dialog{padding:14px}}
</style>
