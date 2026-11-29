<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Chat wiring for the publish approval card: settles through the chat decision store (the same human
  settle path as every approval card), reads the exact version through Files IPC, and opens full size
  in a Files tab until the chat artifact pane can take it.
-->
<template>
  <PublishApprovalCard
    :record="record"
    :settler="settler"
    :loader="loader"
    :opener="opener"
    :now="now ?? store.now.value"
    :viewer-cap="viewerCap"
    :human-name="humanName.value.value"
    :action-error="store.actionError(record.id)"
  />
</template>

<script setup lang="ts">
import { useSullaSetting } from '@pkg/composables/preferences/useSullaSetting';
import { openWorkspaceTab } from '@pkg/composables/useBrowserTabs';
import type { DecisionRecord } from '@pkg/shared/decisions';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import PublishApprovalCard from './PublishApprovalCard.vue';
import { ChatDecisions } from '../../composables/useChatDecisions';
import { DecisionStorePublishSettler } from '../../services/publishApproval/DecisionStorePublishSettler';
import { TabPublishApprovalFullSizeOpener } from '../../services/publishApproval/PublishApprovalFullSizeOpener';
import { IpcPublishDraftContentReader, PublishDraftLoader, type PublishDraftIpc } from '../../services/publishApproval/PublishDraftContent';

const props = defineProps<{ record: DecisionRecord; now?: number; viewerCap?: number }>();

const store = ChatDecisions.useChatDecisions();
const humanName = useSullaSetting('primaryUserName', '', 'string', { refreshOnFocus: true });
const settler = new DecisionStorePublishSettler(store, () => props.record);
const loader = new PublishDraftLoader(new IpcPublishDraftContentReader(ipcRenderer as unknown as PublishDraftIpc));
const opener = new TabPublishApprovalFullSizeOpener(request => openWorkspaceTab(request));
</script>
