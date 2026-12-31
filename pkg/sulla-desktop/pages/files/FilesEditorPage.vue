<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <SpreadsheetEditorShell v-if="spreadsheet" :key="`${documentFile.fileId}:${documentFile.reloadNonce ?? 0}`" :tab-id="tabId" :document-file="documentFile" />
  <DocumentPage v-else :tab-id="tabId" :document-file="documentFile" />
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { SpreadsheetFileType } from './SpreadsheetFileType';
import SpreadsheetEditorShell from './spreadsheet/SpreadsheetEditorShell.vue';
import DocumentPage from '../DocumentPage.vue';

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';

const props = defineProps<{ tabId:string; documentFile:NonNullable<BrowserTab['documentFile']> }>();
const documentFile = computed(() => props.documentFile);
const spreadsheet = computed(() => SpreadsheetFileType.formatForPath(documentFile.value.path));
</script>
