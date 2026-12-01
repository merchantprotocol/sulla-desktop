<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The DM home with no conversation open. The mockup has no such state, so it reuses its .welcome block. -->
<script setup lang="ts">
defineProps<{ title: string; text: string; actionLabel?: string | null; notice?: string | null }>();
const emit = defineEmits<{ (event: 'action'): void }>();
</script>

<template>
  <main class="main">
    <div class="msgs">
      <div class="welcome">
        <div class="wi" aria-hidden="true"><svg class="i" viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg></div>
        <h2>{{ title }}</h2>
        <p>{{ text }}</p>
        <button v-if="actionLabel" class="btn sm pri" type="button" @click="emit('action')">{{ actionLabel }}</button>
      </div>
      <div v-if="notice" class="sys bad" role="status"><svg class="i" viewBox="0 0 24 24"><path d="M12 4l9 16H3z" /><path d="M12 10v4M12 17h.01" /></svg><span>{{ notice }}</span></div>
    </div>
  </main>
</template>

<style scoped>
/* From the approved mockup: .main, .msgs, .welcome, .sys.bad, .btn.pri. */
.main{min-width:0;min-height:0;display:flex;flex-direction:column;height:100%}
.msgs{flex:1;min-height:0;overflow-y:auto;padding:18px 20px 10px;display:flex;flex-direction:column;gap:14px}
.welcome{padding:6px 0 4px}
.welcome .wi{width:52px;height:52px;border-radius:14px;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-2);font-size:26px;margin-bottom:8px}
.welcome .wi svg.i{width:24px;height:24px}
.welcome h2{margin:0 0 3px;font-size:19px;font-weight:700}
.welcome p{margin:0 0 10px;color:var(--muted);font-size:12.5px;max-width:560px}
svg.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.sys{align-self:center;display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--muted);padding:5px 12px;border-radius:999px;background:var(--ink-05);max-width:92%;text-align:center}
.sys svg.i{width:13px;height:13px}
.sys.bad{background:var(--bad-soft);color:var(--bad)}
.btn{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);font:inherit;font-size:11.5px;font-weight:500;color:#fff;white-space:nowrap;cursor:pointer}
.btn:hover{background:var(--accent-2)}
</style>
