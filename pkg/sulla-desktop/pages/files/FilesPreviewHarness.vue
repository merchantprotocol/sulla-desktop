<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <DocumentEditorShell v-if="activeEditor" :key="activeEditor.id" :data-source="dataSource" :item="activeEditor" :files="collectionFiles.length ? collectionFiles : openEditors" @back="activeEditor=null" @select="selectEditor" @saved="updateEditor" />
  <FilesBrowser v-else tab-id="synthetic-files-preview" :data-source="dataSource" :navigation="navigation" @navigation-consumed="navigation = undefined" @open-editor="openEditor" />
</template>

<script setup lang="ts">
import { ref } from 'vue';
import DocumentEditorShell from './editor/DocumentEditorShell.vue';
import FilesBrowser from './FilesBrowser.vue';
import { SyntheticFilesDataSource } from './SyntheticFilesDataSource';
import { SyntheticFilesFixtures } from './synthetic/SyntheticFilesFixtures';
import { SyntheticFilesStore } from './synthetic/SyntheticFilesStore';
import type { FilesItem } from './types';
const query = new URLSearchParams(window.location.search || window.location.hash.split('?')[1] || '');
const dataSource = query.get('fixture') === 'page-scroll'
  ? new SyntheticFilesDataSource(new SyntheticFilesStore(new SyntheticFilesFixtures(Date.now(), true), ':page-scroll'))
  : new SyntheticFilesDataSource();
const navigation = ref<{ section:string; fileId:string } | undefined>(query.has('fileId') ? { section: query.get('section') || 'detail', fileId: query.get('fileId')! } : undefined);
const openEditors=ref<FilesItem[]>([]);const activeEditor=ref<FilesItem|null>(null);const collectionFiles=ref<FilesItem[]>([]);
async function refreshCollectionFiles(){const snapshot=await dataSource.load();collectionFiles.value=snapshot.files;}
function openEditor(item:FilesItem){if(!openEditors.value.some(file=>file.id===item.id))openEditors.value.push(item);activeEditor.value=item;void refreshCollectionFiles();}
function selectEditor(item:unknown){if(item&&typeof item==='object'&&'id'in item&&'path'in item)activeEditor.value=item as FilesItem;}
function updateEditor(item:FilesItem){const index=openEditors.value.findIndex(file=>file.id===item.id);if(index>=0)openEditors.value[index]=item;activeEditor.value=item;void refreshCollectionFiles();}
</script>
