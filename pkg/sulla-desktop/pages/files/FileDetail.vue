<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <main class="file-detail-main">
    <div class="detail-top">
      <div class="crumbs"><button type="button" @click="emit('close')">My Files</button><template v-for="crumb in pathCrumbs" :key="crumb"><span>›</span><span>{{ crumb }}</span></template></div>
      <div class="title"><span class="file-glyph" v-html="fileIcon(item.mime)" /><b>{{ name }}</b><span v-if="viewVersion" class="pill idle" :title="viewVersion.id">{{ viewVersionLabel }}</span></div>
      <div class="top-actions">
        <button class="btn ghost ico" type="button" title="Back to files" @click="emit('close')"><span class="bi" v-html="icons.previous" /></button>
        <button v-if="viewVersion || supportsDocumentEditor(item.path) || SpreadsheetFileType.formatForPath(item.path)" class="btn" type="button" @click="emit('open')">Open</button>
        <button class="btn" type="button" v-bind="downloadAttributes" @click="download"><span class="bi" v-html="icons.download" /> Download</button>
        <button v-if="activeLink" class="btn" type="button" @click="copyLink"><span class="bi" v-html="icons.link" /> {{ copied ? 'Copied' : 'Copy link' }}</button>
        <button v-if="trashItem" class="btn" type="button" :disabled="busy" @click="restoreTrash">Restore from Trash</button><button v-if="canCheckout && !item.checkout" class="btn" type="button" :disabled="busy" @click="checkout">Check out</button><button v-if="canPublish && hasPendingDraft" class="btn" type="button" :disabled="busy" @click="publishCurrent">Publish current</button><button class="btn primary" type="button" :disabled="!dataSource.capabilities.publicLinks" @click="emit('share')"><span class="bi" v-html="icons.share" /> Share</button>
      </div>
    </div>
    <div class="detail-content">
      <div v-if="actionError" class="error" role="alert">{{ actionError }}</div>
      <div class="detail-grid" :class="{ 'editor-details-grid': previewRoute.kind === 'editor' }">
        <section v-if="previewRoute.kind !== 'editor'" class="card preview-card">
          <template v-if="documentType">
            <div class="document-preview">
              <div v-if="documentPreviewLoading" class="document-state">Loading document preview…</div>
              <div v-else-if="documentPreviewError" class="document-state preview-error" role="alert">{{ documentPreviewError }}</div>
              <!-- renderMarkdown sanitizes before content enters the Files page DOM. -->
              <div v-else-if="documentType === 'markdown'" class="document-markdown" v-html="renderedMarkdown" />
              <pre v-else-if="documentType === 'text'" class="document-text">{{ documentContent }}</pre>
            </div>
            <div class="preview-bar">
              <b>{{ documentTypeLabel }} preview</b>
              <span class="meta">{{ mediaMeta }}</span><span class="pill" :class="item.syncState === 'online-only' ? 'idle' : 'ok'">{{ syncLabel }}</span>
            </div>
          </template>
          <template v-else>
            <div class="player">
              <video v-if="mediaUrl && item.mime.startsWith('video/')" ref="video" :src="mediaUrl" controls preload="metadata" @error="onMediaError" />
              <audio v-else-if="mediaUrl && item.mime.startsWith('audio/')" ref="audio" :src="mediaUrl" controls preload="metadata" @error="onMediaError" />
              <img v-else-if="mediaUrl && item.mime.startsWith('image/')" :src="mediaUrl" :alt="name" @error="onMediaError">
              <iframe v-else-if="mediaUrl && item.mime === 'application/pdf'" :src="mediaUrl" :title="name" sandbox="" />
              <div v-else-if="dataSource.syntheticPreview" class="synthetic-frame" aria-label="Synthetic media preview"><div class="window"><i /><i /><i /><div class="sidebar" /><div class="lines" /></div><span class="play" v-html="icons.play" /></div>
              <div v-else class="preview-unavailable"><span class="unavailable-icon" v-html="fileIcon(item.mime)" /><b>Preview unavailable</b><small>{{ previewStatus }}</small></div>
            </div>
            <div class="preview-bar">
              <div class="seg"><button v-for="tab in availableMediaTabs" :key="tab" type="button" :class="{ on: mediaTab === tab }" @click="mediaTab = tab">{{ tab }}</button></div>
              <span class="meta">{{ mediaMeta }}</span><span class="pill" :class="item.syncState === 'online-only' ? 'idle' : 'ok'">{{ syncLabel }}</span>
            </div>
            <div class="media-pane">
              <template v-if="mediaTab === 'Preview'">
                <h3>Preview <span class="muted">{{ item.mime }}</span></h3><p v-if="mediaUrl && item.mime === 'application/pdf'" class="preview-note">This PDF preview is sandboxed. Download the file if it cannot be displayed.</p><p v-else class="preview-note">{{ mediaUrl ? 'Use the player above to review this file.' : previewStatus }}</p><button v-if="mediaUrl && item.mime === 'application/pdf'" class="btn sm" type="button" v-bind="downloadAttributes" @click="download">Download PDF</button>
              </template>
              <template v-else-if="mediaTab === 'Transcript'">
                <h3>Transcript <span class="pill idle">{{ detail?.recording?.generator || 'Not generated' }}</span><small>Click a time to jump</small></h3>
                <div v-if="transcript.length" class="timeline"><template v-for="segment in transcript" :key="segment.start"><button type="button" @click="seek(segment.start)">{{ duration(segment.start) }}</button><p>{{ segment.text }}</p></template></div>
                <p v-else class="empty">No transcript is available for this version.</p>
              </template>
              <template v-else>
                <h3>Chapters <span class="pill idle">{{ chapters.length }}</span></h3>
                <div v-if="chapters.length" class="chapters"><button v-for="chapter in chapters" :key="chapter.start" type="button" @click="seek(chapter.start)"><b>{{ chapter.title }}</b><span>{{ duration(chapter.start) }}–{{ duration(chapter.end) }}</span></button></div>
                <p v-else class="empty">No chapters are available for this version.</p>
              </template>
            </div>
          </template>
        </section>

        <aside class="side">
          <section class="card side-card">
            <div class="tabs"><button v-for="tab in sideTabs" :key="tab" type="button" :class="{ on: sideTab === tab }" @click="sideTab = tab">{{ tab }}<span v-if="tab === 'Versions'" class="tag">{{ versions.length || item.versionCount }}</span></button></div>
            <div v-if="loading" class="pane state">Loading file details…</div>
            <div v-else-if="sideTab === 'Details'" class="pane">
              <section v-if="permissions.canManage && item.versioning" class="lifecycle-settings" aria-labelledby="lifecycle-settings-title">
                <div class="section-heading"><h4 id="lifecycle-settings-title">Versioning settings</h4><span class="pill idle">Service controlled</span></div>
                <form @submit.prevent="saveLifecycleSettings">
                  <label class="check"><input v-model="lifecycleForm.enabled" type="checkbox"> Enable versioning</label>
                  <label class="check"><input v-model="lifecycleForm.majorMinor" type="checkbox" :disabled="!lifecycleForm.enabled"> Major/minor versions</label>
                  <label class="check"><input v-model="lifecycleForm.requireApproval" type="checkbox" :disabled="!lifecycleForm.enabled"> Require approval before publish</label>
                  <label class="check"><input v-model="lifecycleForm.requireCheckout" type="checkbox" :disabled="!lifecycleForm.enabled"> Require checkout</label>
                  <button class="btn sm" type="submit" :disabled="busy">Save settings</button>
                </form>
                <div v-if="permissions.canManage && item.record?.status === 'none'" class="irreversible-control">
                  <label class="check"><input v-model="policyLockConfirmed" type="checkbox"> I understand a policy record lock is irreversible for this file.</label>
                  <button class="btn sm danger" type="button" :disabled="busy || !policyLockConfirmed" @click="lockRecord('policy')">Apply policy lock</button>
                </div>
              </section>
              <p v-if="item.retention?.reason" class="retention-reason">Retention lock: {{ item.retention.reason }}</p>
              <section v-if="actionForm" class="lifecycle-form" aria-live="polite">
                <div class="section-heading"><h4>{{ actionForm === 'retention' ? 'Retention policy' : actionForm === 'publish' ? 'Publish version' : 'Check in version' }}</h4><button class="link" type="button" @click="closeActionForm">Cancel</button></div>
                <form @submit.prevent="submitActionForm">
                  <template v-if="actionForm === 'retention'">
                    <label>Mode<select v-model="retentionForm.mode"><option value="none">No retention policy</option><option value="date">Retain until date</option><option value="event">Retain until event</option></select></label>
                    <label v-if="retentionForm.mode === 'date'">Retain until<input v-model="retentionForm.date" type="date" required><small v-if="retentionError" class="field-error">{{ retentionError }}</small></label>
                    <template v-if="retentionForm.mode === 'event'"><label>Event name<input v-model="retentionForm.eventType" required maxlength="120"></label><label>Duration (days)<input v-model.number="retentionForm.durationDays" type="number" min="0" max="2147483647" step="1" required></label><label class="check"><input v-model="retentionForm.eventOccurred" type="checkbox"> Event has occurred</label><label v-if="retentionForm.eventOccurred">Occurred at<input v-model="retentionForm.eventOccurredAt" type="datetime-local" required></label></template>
                  </template>
                  <label v-else>Comment<input v-model="actionComment" :placeholder="actionForm === 'publish' ? 'Optional publication comment' : 'Describe this version'"></label>
                  <p v-if="actionForm === 'publish'" class="note">This becomes the approved version. You can publish a newer version later.</p>
                  <button class="btn sm primary" type="submit" :disabled="busy">{{ actionForm === 'retention' ? 'Save retention' : actionForm === 'publish' ? 'Publish version' : 'Check in version' }}</button>
                </form>
              </section>
              <section v-if="canPurge" class="lifecycle-form purge-form" aria-labelledby="purge-title">
                <div class="section-heading"><h4 id="purge-title">Permanent disposal</h4><span class="pill draft">Irreversible</span></div>
                <p>This removes the file metadata and asks the service to dispose of its chunks and retained artifacts. The service will report if cleanup still requires recovery.</p>
                <label class="check"><input v-model="purgeConfirmed" type="checkbox"> I understand this invalidates Trash restore for this file.</label>
                <button class="btn sm danger" type="button" :disabled="busy || !purgeConfirmed" @click="purgeTrash">Request permanent deletion</button>
              </section>
              <dl class="kv"><dt>Type</dt><dd>{{ item.mime }}</dd><dt>Size</dt><dd>{{ formatBytes(item.size) }}</dd><dt v-if="detail?.recording?.duration_seconds">Length</dt><dd v-if="detail?.recording?.duration_seconds">{{ duration(detail.recording.duration_seconds) }}</dd><dt>Location</dt><dd>My Files › {{ pathCrumbs.join(' › ') }}</dd><dt>Owner</dt><dd>{{ owner }}</dd><dt>Modified</dt><dd>{{ formatDate(item.updatedAt) }}</dd><dt v-if="item.checkout">Checkout</dt><dd v-if="item.checkout">{{ item.checkout.userId }} · {{ formatDate(item.checkout.at) }}<button v-if="canCheckout" class="link" type="button" :disabled="busy" @click="releaseCheckout">Release</button></dd><dt v-if="item.retention">Retention</dt><dd v-if="item.retention"><span class="pill idle">{{ item.retention.mode }}</span><span v-if="item.retention.retainUntil"> · until {{ shortDate(item.retention.retainUntil) }}</span><button v-if="canManageLifecycle" class="link" type="button" :disabled="busy" @click="changeRetention">Change</button></dd><dt v-if="item.record">Record</dt><dd v-if="item.record"><span class="pill idle">{{ item.record.status }}</span><span v-if="item.record.lockedBy"> · locked by {{ item.record.lockedBy }}</span><button v-if="canManageLifecycle && item.record.status === 'none'" class="link" type="button" :disabled="busy" @click="lockRecord('ordinary')">Lock</button><button v-else-if="canManageLifecycle && item.record.status === 'ordinary'" class="link" type="button" :disabled="busy" @click="unlockRecord">Unlock</button></dd><dt v-if="item.disposal">Disposal</dt><dd v-if="item.disposal"><span class="pill" :class="item.disposal.status === 'pending' ? 'idle' : item.disposal.status === 'approved' ? 'ok' : 'draft'">{{ item.disposal.status }}</span><span v-if="item.disposal.extendedUntil"> · extended until {{ shortDate(item.disposal.extendedUntil) }}</span><template v-if="canManageLifecycle && item.disposal.status === 'pending'"><button class="link" type="button" :disabled="busy" @click="reviewDisposal('reject')">Keep</button><button class="link" type="button" :disabled="busy" @click="reviewDisposal('approve')">Approve disposal</button><label class="inline-date">Extend until<input v-model="disposalExtendedUntil" type="date"><button class="link" type="button" :disabled="busy" @click="reviewDisposal('extend', disposalExtendedUntil)">Extend</button></label></template></dd><dt>Index</dt><dd><b>{{ item.indexStatus }}</b> · {{ item.indexReason }} <button v-if="['failed', 'unsupported'].includes(item.indexStatus)" class="link" type="button" :disabled="busy" @click="reindex">Re-index</button></dd><dt>Sync</dt><dd>{{ syncLabel }} <button v-if="item.syncState === 'online-only' && dataSource.capabilities.onlineOnly && dataSource.keepOnMac" class="link" type="button" :disabled="busy" @click="keepOnMac">Keep on this computer</button><button v-else-if="dataSource.capabilities.onlineOnly && dataSource.makeOnlineOnly" class="link" type="button" :disabled="busy" @click="makeOnlineOnly">Make online only</button></dd><dt>Public link</dt><dd><template v-if="activeLink"><span class="pill ok">On</span> {{ activeLink.viewCount }} views<template v-if="activeLink.expiresAt"> · expires {{ shortDate(activeLink.expiresAt) }}</template></template><span v-else>Off</span></dd></dl>
              <div class="section"><h4>Made by</h4><div class="provenance"><span class="agent">S</span><div><b>{{ provenanceTitle }}</b><small>{{ provenanceDetail }}</small></div></div></div>
              <div v-if="detail?.links.length" class="section"><h4>Linked files</h4><div class="links"><button v-for="link in detail.links" :key="`${link.id}-${link.direction}`" type="button" @click="emit('open-linked', link.id, link.path)"><span class="file-glyph small" v-html="fileIcon(link.mime)" /><span>{{ link.path.split('/').at(-1) }}</span><small>{{ link.direction === 'incoming' ? 'links here' : link.kind.replaceAll('_', ' ') }}</small></button></div></div>
            </div>
            <div v-else-if="sideTab === 'Versions'" class="pane versions">
              <div class="version-actions"><button v-if="canCheckin" class="btn sm" type="button" :disabled="busy" @click="checkin('minor')">New minor version</button><button v-if="canCheckin" class="btn sm" type="button" :disabled="busy" @click="checkin('major')">New major version</button></div><div v-for="(version, index) in versions" :key="version.id" class="version"><span class="version-number" :class="{ current: version.current }">{{ version.versionNumber || `v${ versions.length - index }` }}</span><div><b>{{ version.message || 'File updated' }}</b><small>{{ formatDate(version.created_at) }} · {{ version.created_by_id }} · {{ formatBytes(version.size) }}</small></div><span v-if="version.current" class="pill ok">Current</span><span v-if="version.publicationStatus === 'published'" class="pill published">Published</span><span v-else-if="version.publicationStatus === 'superseded'" class="pill idle">Superseded</span><span v-else-if="version.publicationStatus === 'draft'" class="pill draft">Draft</span><button v-if="canPublish && version.publicationStatus === 'draft' && !version.deleted" class="btn sm" type="button" :disabled="busy" @click="publish(version.id)">Publish</button><button v-if="!version.current && !version.deleted" class="btn sm" type="button" :disabled="busy" @click="restore(version.id)">Restore</button></div>
              <p class="note">Restoring makes a new version. Nothing is overwritten.</p>
            </div>
            <div v-else-if="sideTab === 'Access'" class="pane">
              <div class="person"><span class="avatar">{{ initials(owner) }}</span><div><b>{{ owner }}</b><small>Direct collection access</small></div><span>{{ detail?.access.role || 'Can view' }}</span></div>
              <div v-for="grant in detail?.access.inherited || []" :key="grant.id" class="person"><span class="avatar alt">{{ initials(grant.principal_id) }}</span><div><b>{{ grant.principal_id }}</b><small>via {{ grant.folder_path }}</small></div><span>Can {{ grant.role }}</span></div>
              <div v-if="activeLink" class="section"><h4>Public link</h4><div class="provenance"><span class="agent">⌁</span><div><b>{{ activeLink.url.replace(/^https?:\/\//, '') }}</b><small>{{ activeLink.mode }} only · {{ activeLink.password ? 'password · ' : '' }}{{ activeLink.viewCount }} views</small></div></div><div class="link-actions"><button class="btn sm" type="button" @click="copyLink">Copy</button><button class="btn sm" type="button" @click="emit('share')">Settings</button><button class="btn sm danger" type="button" @click="revoke">Revoke</button></div></div>
              <button class="btn share-people" type="button" :disabled="!dataSource.capabilities.publicLinks" @click="emit('share')"><span class="bi" v-html="icons.share" /> Share with people</button>
            </div>
            <div v-else class="pane activity">
              <div v-for="event in allActivity" :key="event.id" class="activity-row"><span class="activity-icon">{{ initials(event.who) }}</span><div><b>{{ event.who }}</b> {{ activityLabel(event.action) }}<small>{{ formatDate(event.at) }}<template v-if="event.detail"> · {{ event.detail }}</template></small></div></div>
              <p v-if="!allActivity.length" class="empty">No activity has been recorded yet.</p>
            </div>
          </section>
        </aside>
      </div>
    </div>
  </main>
</template>
<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';

import { FileDetailPreviewRouter } from './FileDetailPreviewRouter';
import { FileDownloadAction } from './FileDownloadAction';
import { supportsDocumentEditor } from './editor/editorTypes';
import { SpreadsheetFileType } from './SpreadsheetFileType';
import { filesItemHasActiveProtection } from './types';
import { renderMarkdown } from '../chat/messages/markdown';

import type { FilesDataSource, FilesDetail, FilesItem, FilesRetentionPolicy, FilesSnapshot, FilesTrashFile, FilesVersion, ShareActivity, ShareLink } from './types';

const props = defineProps<{ item:FilesItem; trashItem?:FilesTrashFile; dataSource:FilesDataSource; collection:FilesSnapshot['collection']; initialTab?:'Details' | 'Versions'; viewVersion?:FilesVersion }>();
const emit = defineEmits<{ close:[]; open:[]; share:[]; restored:[]; 'trash-outcome':[message:string]; 'open-linked':[fileId:string, path:string] }>();
const item = reactive<FilesItem>({ ...props.item });
const trashItem = ref<FilesTrashFile | undefined>(props.trashItem);
const detail = ref<FilesDetail>(); const versions = ref<FilesVersion[]>([]); const links = ref<ShareLink[]>([]); const linkActivity = ref<ShareActivity[]>([]); const mediaUrl = ref(''); const loading = ref(true); const operationBusy = ref(false); const error = ref(''); const copied = ref(false);
const downloadAction = new FileDownloadAction((name, versionId) => props.dataSource.downloadFile(item.id, name, versionId));
const busy = computed(() => operationBusy.value || downloadAction.state.busy);
const actionError = computed(() => [downloadAction.state.error, error.value].filter(Boolean).join(' '));
const previewError = ref(''); const documentContent = ref(''); const documentPreviewLoading = ref(false); const documentPreviewError = ref('');
const mediaTab = ref<'Preview' | 'Transcript' | 'Chapters'>('Preview'); const sideTab = ref<'Details' | 'Versions' | 'Access' | 'Activity'>(props.initialTab || 'Details'); const video = ref<HTMLVideoElement>(); const audio = ref<HTMLAudioElement>();
const mediaTabs = ['Preview', 'Transcript', 'Chapters'] as const; const sideTabs = ['Details', 'Versions', 'Access', 'Activity'] as const;
const previewRouter = new FileDetailPreviewRouter();
const viewVersionId = computed(() => props.viewVersion?.id ?? item.currentVersionId);
const viewVersionLabel = computed(() => props.viewVersion?.versionNumber || (props.viewVersion?.current ? 'Current version' : 'Referenced version'));
watch(() => props.initialTab, tab => { if (tab) sideTab.value = tab });
const name = computed(() => item.path.split('/').at(-1) || item.path); const isUseCase = computed(() => item.path.startsWith('Sulla/Use Cases/')); const activeVersionId = computed(() => item.publishedVersionId || null); const pathCrumbs = computed(() => item.path.split('/').slice(0, -1));
const previewRoute = computed(() => previewRouter.resolve(item.path, item.mime));
const documentType = computed(() => previewRoute.value.kind === 'document' ? previewRoute.value.documentType : undefined);
const documentTypeLabel = computed(() => documentType.value === 'html' ? 'HTML' : documentType.value === 'markdown' ? 'Markdown' : 'Text');
const renderedMarkdown = computed(() => documentType.value === 'markdown' ? renderMarkdown(documentContent.value) : '');
const availableMediaTabs = computed(() => previewRoute.value.kind === 'video' || previewRoute.value.kind === 'audio' ? mediaTabs : ['Preview'] as const);
const transcript = computed(() => detail.value?.recording?.transcript || []); const chapters = computed(() => detail.value?.recording?.chapters || []);
const activeLink = computed(() => links.value.find(link => !link.revokedAt && (!link.expiresAt || Date.parse(link.expiresAt) > Date.now()) && link.targetId === item.id && (!link.targetType || link.targetType === 'file') && (!link.collectionId || link.collectionId === props.collection.id))); const owner = computed(() => item.ownerDisplayName || props.collection.accountName || item.createdById || 'Unknown owner');
const deniedPermissions = Object.freeze({ canEdit: false, canManage: false, canViewDraft: false, canPublish: false });
const permissions = computed(() => detail.value?.capabilities ?? item.capabilities ?? deniedPermissions);
const canPublish = computed(() => Boolean(props.dataSource.publishVersion && permissions.value.canPublish && item.publicationState));
const hasPendingDraft = computed(() => Boolean(item.draftVersionId && item.draftVersionId !== item.publishedVersionId));
const canCheckout = computed(() => Boolean(props.dataSource.checkout && permissions.value.canEdit));
const canCheckin = computed(() => Boolean(props.dataSource.checkin && permissions.value.canEdit && permissions.value.canViewDraft && item.versioning?.enabled));
const canManageLifecycle = computed(() => permissions.value.canManage);
const itemDisposalApproved = computed(() => item.disposal?.status === 'approved');
const itemHasActiveProtection = computed(() => filesItemHasActiveProtection(item));
const canPurge = computed(() => Boolean(trashItem.value && item.deletedAt && props.dataSource.purgeTrashItem && permissions.value.canManage && itemDisposalApproved.value && !itemHasActiveProtection.value));
const syncLabel = computed(() => item.syncState === 'online-only' ? 'Online only · streams from server' : props.collection.home === 'synced' ? 'Synced with server' : 'Kept on this computer');
const mediaMeta = computed(() => detail.value?.recording?.duration_seconds ? `${ duration(detail.value.recording.duration_seconds) } · ${ detail.value.recording.language?.toUpperCase() || 'Auto' } transcript` : `${ formatBytes(props.viewVersion?.size ?? item.size) } · ${ item.mime }`);
const supportsMedia = computed(() => previewRoute.value.kind === 'video' || previewRoute.value.kind === 'audio' || previewRoute.value.kind === 'image' || previewRoute.value.kind === 'pdf');
const previewStatus = computed(() => previewError.value || (supportsMedia.value ? 'A preview could not be loaded for this file.' : 'This file type does not have an inline preview.'));
const provenanceTitle = computed(() => item.createdByType === 'agent-run' ? `Sulla · ${ item.createdById }` : owner.value); const provenanceDetail = computed(() => detail.value?.recording ? `Transcribed by ${ detail.value.recording.generator || 'Sulla' } on ${ formatDate(detail.value.recording.generated_at || item.updatedAt) }.` : `Created by ${ detail.value?.provenance.id || item.createdById }.`);
const allActivity = computed(() => [
  ...(detail.value?.activity || []).map(event => {
    let detail = event.device_or_run_id;
    if (event.action === 'use-case-model-conflict' && event.message) {
      const version = versions.value.find(row => row.id === event.version_id)?.versionNumber ?? event.version_id;
      detail = version ? `Version ${ version } · ${ event.message }` : event.message;
    }
    return { id: event.id, who: event.who_id, action: event.action, at: event.at, detail };
  }),
  ...linkActivity.value.map(event => ({ id: `link-${ event.id }`, who: 'Public link', action: event.action, at: event.occurredAt, detail: event.detail })),
].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)));

onMounted(async() => {
  documentPreviewLoading.value = documentType.value !== undefined;
  const [metadata] = await Promise.allSettled([props.dataSource.detail(item.id)]);

  if (metadata.status === 'fulfilled') {
    detail.value = metadata.value.recording?.version_id === viewVersionId.value || !props.viewVersion
      ? metadata.value : { ...metadata.value, recording: undefined };
    if (metadata.value.item) Object.assign(item, metadata.value.item);
  }
  else error.value = metadata.reason instanceof Error ? metadata.reason.message : String(metadata.reason);
  const [history] = await Promise.allSettled([props.dataSource.history(item.id, item.currentVersionId)]);

  if (history.status === 'fulfilled') versions.value = history.value;
  else error.value ||= history.reason instanceof Error ? history.reason.message : String(history.reason);
  const hasDocumentPreview = documentType.value !== undefined;
  documentPreviewLoading.value = hasDocumentPreview;
  const [publicLinks, source, documentSource] = await Promise.allSettled([
    props.dataSource.listPublicLinks?.() || Promise.resolve([]),
    supportsMedia.value ? props.dataSource.mediaUrl(item.id, viewVersionId.value) : Promise.resolve(''),
    hasDocumentPreview ? props.dataSource.preview(item.id, viewVersionId.value) : Promise.resolve(undefined),
  ]);
  if (publicLinks.status === 'fulfilled') links.value = publicLinks.value;
  if (source.status === 'fulfilled') mediaUrl.value = source.value;
  else onMediaError();
  if (documentSource.status === 'fulfilled' && documentSource.value) documentContent.value = new TextDecoder().decode(documentSource.value.data);
  else if (documentSource.status === 'rejected') documentPreviewError.value = documentSource.reason instanceof Error ? documentSource.reason.message : String(documentSource.reason);
  documentPreviewLoading.value = false;
  if (activeLink.value && props.dataSource.shareActivity) linkActivity.value = await props.dataSource.shareActivity(activeLink.value.id).catch(() => []);
  loading.value = false;
});
function onMediaError() { mediaUrl.value = ''; previewError.value = 'Couldn’t load this preview. Check your Files connection or try opening the file.' }
const downloadAttributes = computed(() => ({ 'aria-label': 'Download ' + name.value, disabled: busy.value }));
function download() { return downloadAction.download(name.value, viewVersionId.value) }
async function restore(id:string) { await runLifecycle(() => props.dataSource.restoreVersion(item.id, id, item.currentVersionId)) }
type ActionForm = 'publish' | 'checkin' | 'retention'; const actionForm = ref<ActionForm>(); const actionVersionId = ref(''); const actionKind = ref<'major'|'minor'>('minor'); const actionComment = ref(''); const retentionError = ref(''); const policyLockConfirmed = ref(false); const disposalExtendedUntil = ref(''); const purgeConfirmed = ref(false);
const lifecycleForm = reactive({ enabled: item.versioning?.enabled ?? false, majorMinor: item.versioning?.majorMinor ?? false, requireApproval: item.versioning?.requireApproval ?? false, requireCheckout: item.versioning?.requireCheckout ?? false });
const retentionForm = reactive({ mode: (item.retention?.mode === 'retain-until' ? 'date' : item.retention?.mode === 'event' ? 'event' : 'none') as 'none'|'date'|'event', date: item.retention?.retainUntil?.slice(0, 10) || '', eventType: item.retention?.eventType || '', durationDays: item.retention?.durationDays ?? 0, eventOccurred: Boolean(item.retention?.eventOccurredAt), eventOccurredAt: item.retention?.eventOccurredAt?.slice(0, 16) || '' });
function openPublish(id:string) { actionForm.value = 'publish'; actionVersionId.value = id; actionComment.value = ''; sideTab.value = 'Details' }
function openCheckin(kind:'major'|'minor') { actionForm.value = 'checkin'; actionKind.value = kind; actionVersionId.value = item.currentVersionId; actionComment.value = ''; sideTab.value = 'Details' }
function closeActionForm() { actionForm.value = undefined; retentionError.value = '' }
function parseDateOnly(value:string):Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);

  if (!match) return undefined;
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day, 23, 59, 59));

  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day ? parsed : undefined;
}
function parseLocalDateTime(value:string):Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);

  if (!match) return undefined;
  const [, rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond = '0'] = match;
  const expected = [rawYear, rawMonth, rawDay, rawHour, rawMinute, rawSecond].map(Number);
  const parsed = new Date(value);

  if (!Number.isFinite(parsed.getTime())) return undefined;
  const actual = [parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate(), parsed.getHours(), parsed.getMinutes(), parsed.getSeconds()];

  return actual.every((part, index) => part === expected[index]) ? parsed : undefined;
}
async function submitActionForm() {
  if (!actionForm.value) return;
  error.value = '';
  retentionError.value = '';
  if (actionForm.value === 'publish') {
    if (!props.dataSource.publishVersion || !actionVersionId.value) return;
    if (await runLifecycle(() => props.dataSource.publishVersion!(item.id, actionVersionId.value, item.draftVersionId, actionComment.value.trim() || undefined))) closeActionForm();
    return;
  }
  if (actionForm.value === 'checkin') {
    if (!props.dataSource.checkin || !actionVersionId.value) return;
    if (await runLifecycle(() => props.dataSource.checkin!(item.id, actionVersionId.value, actionKind.value, actionComment.value.trim(), false))) closeActionForm();
    return;
  }
  if (!props.dataSource.updateRetention) return;
  let policy:FilesRetentionPolicy;

  if (retentionForm.mode === 'none') policy = { mode: 'none' };
  else if (retentionForm.mode === 'date') {
    const parsed = parseDateOnly(retentionForm.date);

    if (!parsed) { retentionError.value = 'Enter a valid retention date.'; return }
    policy = { mode: 'retain-until', retainUntil: parsed.toISOString() };
  } else {
    const durationDays = Number(retentionForm.durationDays);
    const occurredAt = retentionForm.eventOccurred ? parseLocalDateTime(retentionForm.eventOccurredAt) : undefined;

    if (!retentionForm.eventType.trim() || !Number.isSafeInteger(durationDays) || durationDays < 0 || durationDays > 2_147_483_647) { retentionError.value = 'Enter an event name and a non-negative whole-number duration.'; return }
    if (retentionForm.eventOccurred && !occurredAt) { retentionError.value = 'Enter a valid event occurrence date and time.'; return }
    policy = { mode: 'event', eventType: retentionForm.eventType.trim(), durationDays, eventOccurredAt: occurredAt?.toISOString() ?? null };
  }
  if (await runLifecycle(() => props.dataSource.updateRetention!(item.id, policy))) closeActionForm();
}
async function publish(id:string) { openPublish(id) }
async function publishCurrent() { openPublish(item.currentVersionId) }
async function checkin(kind:'major'|'minor') { openCheckin(kind) }
async function reloadTrashStateAfterConflict(cause:unknown):Promise<void> {
  const message = cause instanceof Error ? cause.message : String(cause);
  const [loaded] = await Promise.allSettled([props.dataSource.load(), refreshLifecycleState()]);

  if (loaded.status === 'fulfilled') {
    const authoritative = loaded.value.trash?.find((candidate):candidate is FilesTrashFile => candidate.kind === 'file' && candidate.id === item.id);

    trashItem.value = authoritative;
    if (authoritative) Object.assign(item, authoritative);
  }
  error.value = message;
}
async function restoreTrash() {
  if (!trashItem.value || !props.dataSource.restoreTrashItem) return;
  operationBusy.value = true; error.value = '';
  try { await props.dataSource.restoreTrashItem(trashItem.value); emit('restored') }
  catch (cause) { await reloadTrashStateAfterConflict(cause) }
  finally { operationBusy.value = false }
}
async function purgeTrash() {
  if (!props.dataSource.purgeTrashItem || !trashItem.value || !canPurge.value || !purgeConfirmed.value) return;
  operationBusy.value = true; error.value = '';
  try {
    const result = await props.dataSource.purgeTrashItem(trashItem.value);
    if (result.status === 'recovery-required') {
      emit('trash-outcome', result.reason || `Metadata was removed, but cleanup still requires recovery (chunks ${ result.chunks }; retained artifacts ${ result.retainedArtifacts }).`);
      return;
    }
    purgeConfirmed.value = false; emit('restored');
  } catch (cause) { await reloadTrashStateAfterConflict(cause) }
  finally { operationBusy.value = false }
}
async function checkout() { if (!props.dataSource.checkout || !permissions.value.canEdit) return; await runLifecycle(() => props.dataSource.checkout!(item.id)) }
async function releaseCheckout() { if (!props.dataSource.checkout || !permissions.value.canEdit) return; await runLifecycle(() => props.dataSource.checkout!(item.id, true)) }
async function changeRetention() { if (!permissions.value.canManage) return; actionForm.value = 'retention'; retentionError.value = ''; error.value = ''; sideTab.value = 'Details' }
async function saveLifecycleSettings() { if (!props.dataSource.updateLifecycle || !permissions.value.canManage) return; await runLifecycle(() => props.dataSource.updateLifecycle!(item.id, { ...lifecycleForm })) }
async function lockRecord(status:'ordinary'|'policy') { if (!props.dataSource.recordLock || !permissions.value.canManage) return; if (await runLifecycle(() => props.dataSource.recordLock!(item.id, status))) policyLockConfirmed.value = false }
async function unlockRecord() { if (!props.dataSource.unlockRecord || !permissions.value.canManage) return; await runLifecycle(() => props.dataSource.unlockRecord!(item.id)) }
async function reviewDisposal(decision:'approve'|'reject'|'extend', extendedUntil?:string) {
  if (!props.dataSource.disposalReview || !permissions.value.canManage) return;
  error.value = '';
  const extension = decision === 'extend' && extendedUntil ? parseDateOnly(extendedUntil) : undefined;

  if (decision === 'extend' && (!extension || extension.getTime() <= Date.now())) { error.value = 'Enter a valid future extension date.'; return }
  if (await runLifecycle(() => props.dataSource.disposalReview!(item.id, decision, extension?.toISOString()))) disposalExtendedUntil.value = '';
}
async function refreshLifecycleState():Promise<void> {
  const metadata = await props.dataSource.detail(item.id);

  detail.value = metadata;
  if (metadata.item) Object.assign(item, metadata.item);
  versions.value = await props.dataSource.history(item.id, item.currentVersionId);
  Object.assign(lifecycleForm, {
    enabled:         item.versioning?.enabled ?? false,
    majorMinor:      item.versioning?.majorMinor ?? false,
    requireApproval: item.versioning?.requireApproval ?? false,
    requireCheckout: item.versioning?.requireCheckout ?? false,
  });
}
async function runLifecycle(action:() => Promise<void>, refresh = true):Promise<boolean> {
  operationBusy.value = true;
  error.value = '';
  try {
    await action();
    if (refresh) await refreshLifecycleState();
    return true;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    await refreshLifecycleState().catch(() => undefined);
    return false;
  } finally {
    operationBusy.value = false;
  }
}
async function reindex() { operationBusy.value = true; try { await props.dataSource.reindex(item.id); emit('restored') } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause) } finally { operationBusy.value = false } }
async function revoke() { if (!activeLink.value || !props.dataSource.revokePublicLink) return; operationBusy.value = true; try { await props.dataSource.revokePublicLink(activeLink.value.id); activeLink.value.revokedAt = new Date().toISOString() } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause) } finally { operationBusy.value = false } }
async function keepOnMac() { if (!props.dataSource.keepOnMac) return; operationBusy.value = true; try { await props.dataSource.keepOnMac(item.id); emit('restored') } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause) } finally { operationBusy.value = false } }
async function makeOnlineOnly() { if (!props.dataSource.makeOnlineOnly) return; operationBusy.value = true; try { await props.dataSource.makeOnlineOnly(item.id); emit('restored') } catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause) } finally { operationBusy.value = false } }
async function copyLink() { if (!activeLink.value) return; try { await navigator.clipboard.writeText(activeLink.value.url); copied.value = true; setTimeout(() => { copied.value = false }, 1500) } catch { error.value = 'The link could not be copied.' } }
function seek(seconds:number) { const media = video.value || audio.value; if (media) { media.currentTime = seconds; media.play().catch(() => undefined) } mediaTab.value = 'Preview' }
function duration(seconds:number) { const value = Math.max(0, Math.round(Number(seconds) || 0)); return `${ Math.floor(value / 60) }:${ String(value % 60).padStart(2, '0') }` }
function formatBytes(bytes:number) { if (!bytes) return '0 B'; const units = ['B', 'KB', 'MB', 'GB']; const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1); return `${ Number((bytes / 1024 ** index).toFixed(index ? 1 : 0)) } ${ units[index] }` }
function formatDate(value:string) { return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) }
function shortDate(value:string) { return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(value)) }
function initials(value:string) { return value.split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase() || '?' }
function activityLabel(action:string) { return ({ preview: 'opened this file', download: 'downloaded this file', viewed: 'opened the public link', downloaded: 'downloaded from the public link', transcript: 'added a transcript', upload: 'uploaded this file', 'version-restore': 'restored a version', 'use-case-model-conflict': 'reported a model settings conflict' } as Record<string, string>)[action] || action.replaceAll('-', ' ') }
function fileIcon(mime:string) { if (mime.startsWith('video/')) return icons.video; if (mime.startsWith('audio/')) return icons.audio; if (mime.startsWith('image/')) return icons.image; if (mime === 'application/pdf') return icons.pdf; return icons.file }
const icons = {
  previous: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v11M7 11l5 5 5-5M4 19h16"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.5 1.5"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.5-1.5"/></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="M8.2 10.8l7.6-4M8.2 13.2l7.6 4"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M20 15l-4.5-4.5L7 19"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v5h5"/><path d="M9 17v-5h2a1.5 1.5 0 0 1 0 3H9"/></svg>',
};
</script>
<style scoped>
.file-detail-main{min-width:0;min-height:0;overflow:auto;color:var(--text-primary);background:var(--bg-page);font:13px/1.45 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;background-image:radial-gradient(900px 500px at 15% -10%,var(--bg-info),transparent 60%),radial-gradient(700px 400px at 100% 0%,var(--bg-info),transparent 55%)}button{font:inherit;color:inherit;cursor:pointer}.detail-top{display:flex;align-items:center;gap:14px;padding:12px 28px;border-bottom:1px solid var(--border-default);background:var(--bg-surface-alt);backdrop-filter:blur(10px);position:sticky;top:0;z-index:5}.crumbs{display:flex;gap:6px;color:var(--text-muted);font-size:12.5px;white-space:nowrap}.crumbs button{padding:0;border:0;background:none;color:var(--text-secondary)}.title{display:flex;align-items:center;gap:10px;min-width:0}.title b{overflow:hidden;font-size:13.5px;font-weight:600;text-overflow:ellipsis;white-space:nowrap}.file-glyph{display:grid;width:26px;height:26px;place-items:center;border-radius:7px;background:var(--bg-error);color:var(--status-error);font-size:11px;font-weight:700}.file-glyph.small{width:24px;height:24px;background:var(--bg-info);color:var(--accent-primary-hover)}.top-actions{display:flex;align-items:center;gap:8px;margin-left:auto}.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 11px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface);font-size:12.5px;font-weight:500;white-space:nowrap}.btn:hover{border-color:var(--border-info);color:var(--accent-primary-hover)}.btn.primary{border-color:var(--accent-primary);background:var(--accent-primary);color:var(--text-on-accent)}.btn.ghost{border-color:transparent;background:transparent}.btn.ico{width:30px;padding:6px}.btn.sm{padding:3px 8px;font-size:11.5px}.btn.danger{border-color:color-mix(in srgb,var(--status-error) 35%,transparent);color:var(--status-error)}.btn:disabled{cursor:not-allowed;opacity:.5}.detail-content{padding:20px 28px 60px}.detail-grid{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:18px;align-items:start}.card{border:1px solid var(--border-default);border-radius:12px;background:var(--bg-surface);box-shadow:0 1px 2px var(--border-subtle),0 10px 30px -12px var(--border-default);backdrop-filter:blur(12px)}.preview-card{overflow:hidden}.player{position:relative;display:grid;aspect-ratio:16/9;place-items:center;overflow:hidden;background:var(--bg-page)}.player video,.player img,.player iframe{width:100%;height:100%;border:0;object-fit:contain}.player audio{width:min(560px,80%)}.synthetic-frame{position:relative;width:100%;height:100%;background:linear-gradient(135deg,var(--bg-surface-alt),var(--bg-surface-hover))}.synthetic-frame .window{position:absolute;inset:12% 9%;overflow:hidden;border-radius:8px;background:var(--bg-page);box-shadow:var(--elev-float)}.synthetic-frame .window>i{display:inline-block;width:8px;height:8px;margin:8px 0 0 5px;border-radius:50%;background:var(--border-strong)}.synthetic-frame .sidebar{position:absolute;top:22px;bottom:0;width:22%;background:var(--bg-surface-alt);border-right:1px solid var(--border-default)}.synthetic-frame .lines{position:absolute;top:42px;right:12%;left:30%;height:55%;background:repeating-linear-gradient(var(--border-default) 0 8px,transparent 8px 20px)}.play{position:absolute;inset:calc(50% - 32px);display:grid;width:64px;height:64px;place-items:center;border-radius:50%;background:var(--bg-surface);font-size:24px}.preview-bar{background:var(--bg-surface-alt);display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid var(--border-default)}.seg{display:flex;gap:2px;padding:2px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface)}.seg button{padding:4px 9px;border:0;border-radius:6px;background:transparent;color:var(--text-secondary);font-size:12px}.seg button.on{background:var(--bg-info);color:var(--accent-primary-hover);font-weight:600}.meta{color:var(--text-muted);font-size:12px}.pill{display:inline-flex;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600}.preview-bar .pill{margin-left:auto}.pill.ok{background:var(--bg-success);color:var(--status-success)}.pill.idle{background:var(--bg-hover);color:var(--text-secondary)}.media-pane{min-height:150px;padding:14px 16px 16px}.media-pane h3{display:flex;align-items:center;gap:8px;margin:0 0 10px;font-size:13px}.media-pane h3 small{margin-left:auto;color:var(--text-muted);font-weight:400}.muted,.empty,.preview-note{color:var(--text-secondary)}.timeline{font-size:12.5px;line-height:1.55;display:grid;grid-template-columns:52px 1fr;gap:4px 12px}.timeline button{padding:2px 0;border:0;background:none;color:var(--accent-primary-hover);font:11px ui-monospace,monospace;text-align:left}.timeline p{margin:0 0 6px}.chapters{display:grid;gap:6px}.chapters button{display:flex;justify-content:space-between;padding:9px 10px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface);text-align:left}.chapters span{color:var(--text-muted);font:11px ui-monospace,monospace}.side{position:sticky;top:68px}.tabs{display:flex;gap:2px;padding:0 10px;border-bottom:1px solid var(--border-default);overflow:auto}.tabs button{padding:10px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--text-secondary);font-size:12.5px;white-space:nowrap}.tabs button.on{border-bottom-color:var(--accent-primary);color:var(--accent-primary-hover);font-weight:600}.tag{margin-left:3px;padding:1px 5px;border-radius:5px;background:var(--bg-surface-alt);font-size:10px}.pane{padding:14px 16px 16px}.state{color:var(--text-secondary)}.kv{font-size:12.5px;display:grid;grid-template-columns:96px 1fr;gap:7px 10px;margin:0}.kv dt{color:var(--text-muted)}.kv dd{min-width:0;margin:0;overflow-wrap:anywhere}.link{padding:0;border:0;background:none;color:var(--accent-primary-hover);font-weight:500}.section{margin-top:16px}.section h4{margin:0 0 8px;color:var(--text-muted);font-size:10.5px;letter-spacing:.08em;text-transform:uppercase}.provenance{display:flex;gap:10px;padding:10px 12px;border:1px solid var(--border-default);border-radius:9px;background:var(--border-subtle)}.provenance b,.provenance small{display:block}.provenance small{margin-top:1px;color:var(--text-secondary);font-size:11.5px}.agent,.avatar,.activity-icon{display:grid;width:28px;height:28px;flex:none;place-items:center;border-radius:50%;background:linear-gradient(135deg,var(--text-primary),var(--accent-primary));color:var(--text-on-accent);font-size:9px;font-weight:700}.links{display:grid;gap:4px}.links button{display:flex;align-items:center;gap:9px;padding:6px 8px;border:0;border-radius:8px;background:none;text-align:left}.links button:hover{background:var(--bg-info)}.links button>span:nth-child(2){min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.links small{color:var(--text-muted)}.version{display:flex;align-items:flex-start;gap:10px;padding:10px 0;border-bottom:1px solid var(--border-default)}.version>div{min-width:0;flex:1}.version b,.version small{display:block}.version b{font-weight:500}.version small{color:var(--text-muted);font-size:11px}.version-number{padding:2px 6px;border-radius:5px;background:var(--bg-info);color:var(--accent-primary-hover);font:11px ui-monospace,monospace}.version-number.current{background:var(--bg-success);color:var(--status-success)}.note{color:var(--text-muted);font-size:11.5px}.person{display:flex;align-items:center;gap:9px;padding:6px 0}.person>div{min-width:0;flex:1}.person b,.person small{display:block}.person small{color:var(--text-muted);font-size:11px}.person>span:last-child{color:var(--text-secondary);font-size:11.5px}.avatar.alt{background:linear-gradient(135deg,var(--accent-primary-hover),var(--accent-primary))}.link-actions{display:flex;gap:6px;margin-top:10px}.link-actions .danger{margin-left:auto}.share-people{width:100%;margin-top:16px}.activity-row{display:flex;gap:10px;padding-bottom:14px}.activity-row b{font-weight:600}.activity-row small{display:block;color:var(--text-muted);font-size:11px}.activity-icon{width:22px;height:22px}.error{margin-bottom:12px;padding:9px 11px;border-radius:8px;background:var(--bg-error);color:var(--status-error)}@container(max-width:1180px){.detail-grid{grid-template-columns:minmax(0,1fr) 320px}.title b{max-width:280px}}@container(max-width:1120px){.detail-grid{grid-template-columns:1fr}.side{position:static}}@container(max-width:700px){.detail-top{padding:10px 14px;flex-wrap:wrap}.crumbs{display:none}.title{order:2;flex-basis:100%}.top-actions .btn:not(.primary):not(.ico){display:none}.detail-content{padding:12px 12px 40px}.preview-bar{flex-wrap:wrap}.preview-bar .meta{display:none}.kv{grid-template-columns:84px 1fr}}
.file-glyph :deep(svg){width:15px;height:15px}.bi{display:grid;width:13px;height:13px;flex:none}.bi :deep(svg),.unavailable-icon :deep(svg){width:100%;height:100%}.play :deep(svg){width:28px;height:28px}.preview-unavailable{display:grid;justify-items:center;gap:8px;color:var(--text-muted);text-align:center}.preview-unavailable b{color:var(--text-primary);font-size:13px}.preview-unavailable small{max-width:320px}.unavailable-icon{width:38px;height:38px}.pill.draft{background:var(--bg-error);color:var(--status-error)}.pill.published{background:var(--bg-info);color:var(--accent-primary-hover)}.version-actions{display:flex;gap:6px;margin-bottom:8px}.lifecycle-settings,.lifecycle-form{margin-bottom:16px;padding:12px;border:1px solid var(--bg-info);border-radius:9px;background:var(--bg-info)}.section-heading{display:flex;align-items:center;justify-content:space-between;gap:8px}.section-heading h4{margin:0 0 8px}.lifecycle-settings form,.lifecycle-form form{display:grid;gap:8px}.check{display:flex;align-items:center;gap:7px}.lifecycle-form label{display:grid;gap:4px;color:var(--text-secondary);font-size:12px}.lifecycle-form input,.lifecycle-form select{min-height:28px;padding:4px 7px;border:1px solid var(--border-default);border-radius:6px;background:var(--bg-surface);color:inherit}.field-error{color:var(--status-error)}.irreversible-control{display:grid;gap:8px;margin-top:12px;padding-top:10px;border-top:1px solid color-mix(in srgb,var(--status-error) 18%,transparent)}.inline-date{display:inline-flex;align-items:center;gap:4px;margin-left:8px;color:var(--text-secondary);font-size:11px}.inline-date input{width:130px;padding:2px 4px;border:1px solid var(--border-default);border-radius:5px}
.retention-reason{margin:-6px 0 16px;padding:8px 10px;border-radius:7px;background:var(--bg-error);color:var(--status-error);font-size:11.5px}
.purge-form{border-color:color-mix(in srgb,var(--status-error) 32%,transparent);background:var(--bg-error)}.purge-form p{margin:0 0 8px;color:var(--status-error);font-size:11.5px}
.document-preview{box-sizing:border-box;min-height:420px;max-height:calc(100vh - 190px);overflow:auto;background:var(--bg-surface)}
.detail-grid.editor-details-grid{grid-template-columns:minmax(0,1fr)}
.document-state{display:grid;min-height:420px;place-items:center;padding:24px;color:var(--text-muted);text-align:center}
.document-state.preview-error{color:var(--status-error)}
.document-markdown{box-sizing:border-box;max-width:960px;margin:0 auto;padding:28px 36px;color:var(--text-primary);font:14px/1.7 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;overflow-wrap:anywhere}
.document-markdown :deep(h1),.document-markdown :deep(h2),.document-markdown :deep(h3){font-family:var(--font-display);line-height:1.25}
.document-markdown :deep(a){color:var(--accent-primary-hover)}
.document-markdown :deep(pre){overflow:auto;padding:14px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface-alt)}
.document-markdown :deep(code){font-family:var(--font-mono)}
.document-markdown :deep(img){max-width:100%;height:auto}
.document-markdown :deep(table){border-collapse:collapse;max-width:100%}
.document-markdown :deep(th),.document-markdown :deep(td){padding:7px 9px;border:1px solid var(--border-default);text-align:left}
.document-text{box-sizing:border-box;margin:0;padding:24px 32px;color:var(--text-primary);font:13px/1.6 var(--font-mono,ui-monospace,monospace);white-space:pre-wrap;overflow-wrap:anywhere}
.avatar { background: linear-gradient(135deg,var(--status-warning),color-mix(in srgb,var(--status-warning) 78%,var(--accent-primary-hover))) }
.avatar.alt { background: linear-gradient(135deg,var(--accent-primary),color-mix(in srgb,var(--accent-primary) 78%,var(--accent-primary-hover))) }
</style>
