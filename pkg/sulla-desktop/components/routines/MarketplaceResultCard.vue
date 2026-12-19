<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <article
    class="card"
    :data-kind="row.kind"
    :style="presentation.kindColor ? { '--kind-color': presentation.kindColor } : undefined"
    tabindex="0"
    @click="$emit('open', row)"
    @keydown.enter.self="$emit('open', row)"
  >
    <div class="media">
      <img
        v-if="image && !imageFailed"
        :src="image"
        alt=""
        loading="lazy"
        @error="imageFailed = true"
      ><UseCaseIcon
        v-else
        :name="iconName"
      /><span
        v-if="presentation.video"
        class="play"
      ><UseCaseIcon name="play" /></span>
      <span
        v-if="presentation.duration"
        class="duration"
      >{{ presentation.duration }}</span>
      <span
        v-if="!image || imageFailed"
        class="media-title"
      >{{ row.name }} · {{ presentation.topic }}</span>
    </div>
    <div class="copy">
      <span
        class="avatar"
        :class="`kind-${row.kind}`"
      ><UseCaseIcon :name="iconName" /></span><div class="text">
        <h3>{{ row.tagline || row.name }}</h3><p>{{ row.name }}</p><small><button
          type="button"
          :class="{ 'kind-files': row.kind === 'files' }"
          @click.stop="emit('filter', 'type', row.kind)"
        >{{ presentation.kindLabel }}</button><span
          v-if="presentation.isFilesApp"
          class="files-app-badge"
        >Files App</span><button type="button" @click.stop="emit('filter', 'topic', row.topic || row.category || presentation.topic)">{{ presentation.topic }}</button><template v-if="presentation.video"> · Video walkthrough</template><template
          v-for="app in presentation.apps"
          :key="app"
        > · Works with {{ app }}</template><template v-if="presentation.draftsOnly"> · Drafts only</template><template v-if="presentation.price"> · {{ presentation.price }}</template></small>
      </div>
    </div>
    <div
      class="buttons"
      @click.stop
    >
      <button
        class="primary"
        type="button"
        :disabled="purchasePolicy.shouldBuy(row) ? false : Boolean(installStatus)"
        @click="purchasePolicy.shouldBuy(row) ? $emit('buy', row) : $emit('install', row)"
      >
        {{ purchasePolicy.shouldBuy(row) ? `Buy${presentation.price ? ` · ${presentation.price}` : ''}` : installStatus === 'installed' ? 'Added to Sulla' : installStatus === 'installing' ? 'Adding…' : 'Add to Sulla' }}
      </button><button
        type="button"
        @click="$emit('detail', row)"
      >
        View details
      </button>
    </div>
  </article>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import UseCaseIcon from './UseCaseIcon.vue';

import { MarketplaceListingPresenter } from '@pkg/composables/MarketplaceListingPresenter';
import { MarketplacePurchasePolicy } from '@pkg/composables/MarketplacePurchasePolicy';

import type { MarketplaceBrowseRow } from '../../typings/electron-ipc';
const props = defineProps<{ row: MarketplaceBrowseRow; installStatus?: string }>();
const presentation = computed(() => new MarketplaceListingPresenter().present(props.row));
const purchasePolicy = new MarketplacePurchasePolicy();
const emit = defineEmits<{ open: [row: MarketplaceBrowseRow]; detail: [row: MarketplaceBrowseRow]; install: [row: MarketplaceBrowseRow]; buy: [row: MarketplaceBrowseRow]; filter: [key: 'topic' | 'type', value: string] }>();
const image = computed(() => presentation.value.image);
const imageFailed = ref(false);
watch(image, () => { imageFailed.value = false });
const iconName = computed(() => presentation.value.iconName);
</script>
<style scoped>
.card{min-width:0;cursor:pointer}.media{position:relative;aspect-ratio:16/9;border-radius:14px;overflow:hidden;background:var(--surface-2,#f4f5f5);display:grid;place-items:center;color:var(--text-dim,#888)}.media img{width:100%;height:100%;object-fit:cover}.media> :deep(svg){width:34px;height:34px}.play{position:absolute;inset:0;display:grid;place-items:center}.play :deep(svg){width:42px;height:42px;padding:10px;border-radius:50%;background:#ffffffed;color:#222}.copy{display:grid;grid-template-columns:36px minmax(0,1fr);gap:12px;padding:12px 0}.avatar{width:36px;height:36px;border-radius:50%;display:grid;place-items:center;background:var(--surface-2,#f2f4f4);color:var(--accent,#397f99)}.avatar.kind-files{color:var(--kind-color,#3ea89f);background:color-mix(in srgb, var(--kind-color,#3ea89f) 14%, transparent)}.avatar :deep(svg){width:20px;height:20px}.text h3{font-size:15px;line-height:1.35;margin:0 0 4px;font-weight:600}.text p,.text small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:0;color:var(--text-muted,#666);font-size:12px}.text small{margin-top:4px;color:var(--text-dim,#888)}.text small button.kind-files{color:var(--kind-color,#3ea89f)}.files-app-badge{display:inline-flex;align-items:center;margin:0 6px;padding:1px 6px;border-radius:999px;border:1px solid color-mix(in srgb, var(--kind-color,#3ea89f) 45%, transparent);background:color-mix(in srgb, var(--kind-color,#3ea89f) 14%, transparent);color:var(--kind-color,#3ea89f);font-size:10.5px;font-weight:600;vertical-align:middle}.buttons{display:flex;gap:8px}.buttons button{height:34px;border-radius:18px;padding:0 12px;cursor:pointer;font-size:12px}.primary{border:0;background:var(--accent,#397f99);color:white;font-weight:600}.primary:disabled{opacity:.65}.buttons button:last-child{border:1px solid var(--border,#ddd);background:var(--surface-1,#fff);color:var(--text,#222)}
.duration{position:absolute;right:8px;bottom:8px;padding:3px 6px;border-radius:5px;background:#17191bcc;color:#fff;font-size:11px}.media-title{padding:12px;text-align:center;color:var(--text-muted,#666)}
</style>
