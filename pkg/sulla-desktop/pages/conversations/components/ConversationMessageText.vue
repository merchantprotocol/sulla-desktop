<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Renders a message body as text nodes only (never HTML): hostile markup shows as text. -->
<script setup lang="ts">
import type { ConversationChannelMessageSegment } from '../ConversationChannelMessagePresentation';

defineProps<{ segments: readonly ConversationChannelMessageSegment[] }>();
</script>

<template>
  <template v-for="(segment, index) in segments" :key="segment.kind + ':' + index">
    <template v-if="segment.kind === 'text' || segment.kind === 'emoji'">{{ segment.text }}</template>
    <span v-else-if="segment.kind === 'mention'" class="mention">{{ segment.label }}</span>
    <a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noopener noreferrer">{{ segment.text }}</a>
    <code v-else-if="segment.kind === 'inline-code'" class="code">{{ segment.text }}</code>
    <pre v-else class="code block"><code>{{ segment.text }}</code></pre>
  </template>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
a{color:var(--accent-2);text-decoration:underline}
pre.code.block{display:block;margin:4px 0 6px;padding:8px 10px;white-space:pre-wrap;overflow-x:auto}
</style>
