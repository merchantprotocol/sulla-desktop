<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="artifact-list" aria-label="Artifacts in this chat">
    <h2>Artifacts</h2>
    <p v-if="!artifacts.length" class="artifact-empty">No artifacts in this chat yet.</p>
    <ul v-else>
      <li v-for="artifact in artifacts" :key="artifact.id">
        <button type="button" @click="emit('open', artifact)">
          <span class="artifact-name">{{ artifact.name }}</span>
          <span class="artifact-status">{{ artifact.status }}</span>
        </button>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import type { Artifact } from '../../models/Artifact';

defineProps<{ artifacts: readonly Artifact[] }>();
const emit = defineEmits<{ open: [artifact: Artifact] }>();
</script>

<style scoped>
.artifact-list { padding: 20px; color: var(--text-primary); font-family: var(--font-body); }
.artifact-list h2 { margin: 0 0 12px; font-size: 21px; }
.artifact-list ul { margin: 0; padding: 0; list-style: none; }
.artifact-list li + li { border-top: 1px solid var(--border-default); }
.artifact-list button { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 4px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.artifact-list button:hover { color: var(--accent); }
.artifact-list button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.artifact-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.artifact-status, .artifact-empty { color: var(--text-secondary); font-size: 12px; }
</style>
