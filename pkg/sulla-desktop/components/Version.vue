<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<script lang="ts">
import { defineComponent } from 'vue';

import { BuildIdentityDisplay } from '@pkg/utils/buildIdentity';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
export default defineComponent({
  name:  'version',
  props: {
    icon: {
      type:    String,
      default: '',
    },
    isStatusBarItem: {
      type:    Boolean,
      default: false,
    },
  },
  data() {
    return { version: this.t('product.versionChecking'), buildIdentity: new BuildIdentityDisplay() };
  },
  computed: {
    displayVersion(): string {
      return this.buildIdentity.withVersion(this.version);
    },
    getTooltip() {
      return {
        content:     `<b>${ this.t('product.version') }</b>: ${ this.displayVersion}<br>${ this.buildIdentity.fullShaTooltip }`,
        html:        true,
        placement:   'top',
        popperClass: 'tooltip-footer',
      };
    },
  },
  mounted() {
    ipcRenderer.on('get-app-version', (event, version) => {
      this.version = version;
    });
    ipcRenderer.send('get-app-version');
  },
});
</script>

<template>
  <span
    v-clean-tooltip="isStatusBarItem ? getTooltip : {}"
    :title="buildIdentity.fullShaTooltip"
    class="versionInfo"
  >
    <i
      v-if="icon"
      class="item-icon"
      :class="icon"
    />
    <span
      class="item-label"
    >
      <b>{{ t('product.version') }}:</b>
    </span>
    <span
      class="item-value"
    >
      {{ displayVersion }}
    </span>
  </span>
</template>
