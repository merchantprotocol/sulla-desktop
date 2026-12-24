<!-- Sulla Desktop · https://sulladesktop.com | Copyright (c) 2025-2026 Merchant Protocol LLC. | SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ipcRenderer, webUtils } from 'electron';

import type { GitHubStarRepoResult } from '@pkg/agent/tools/github/GitHubStarRepoService';
import type { SupportFeedbackCategory } from '@pkg/main/support/SupportFeedbackService';
import type { SupportReferralProfile } from '@pkg/main/support/SupportReferralService';
import SupportReferralPanel from '@pkg/components/support/SupportReferralPanel.vue';
import SupportTestimonialPanel from '@pkg/components/support/SupportTestimonialPanel.vue';
import { SupportIpcErrorParser } from '@pkg/components/support/supportIpcError';

type Attachment = { name: string; path: string; size: number };
type UpdateState = { phase: string; currentVersion: string; availableVersion?: string; channel: 'lts' | 'nightly'; pinnedVersion?: string; lastUpdateResult?: { previousVersion: string; newVersion: string; channel: 'lts' | 'nightly'; completedAt: string; status?: 'completed' | 'failed'; error?: string; rolledBack?: boolean } };
type Message = { id: string; createdAt: string; body: string; sender?: 'user' | 'support'; attachments: Attachment[] };
type Ticket = Message & { subject: string; status?: string; replies: Message[] };
type Activity = { id: string; tool: string; summary: string; inputSummary: Record<string, unknown>; status: string; startedAt: string; completedAt?: string; durationMs?: number };
type State = { logging: { sources: Record<string, boolean>; autoEnabledUntil?: string; lastErrorAt?: string }; feedback: Message[]; tickets: Ticket[]; privacy: { errorReports: boolean; metricsConsent: boolean; autoAttachLogs: boolean }; remote: { status: string; message?: string; requestedAt?: string; offeredAt?: string; offeredBy?: string; approvedAt?: string; expiresAt?: string; endedAt?: string; endReason?: string; activity: Activity[] } };

const sections = ['home', 'logs', 'feedback', 'testimonial', 'referral', 'tickets', 'remote', 'privacy'] as const;
const labels: Record<string, string> = {
  home:        'Support Center',
  logs:        'Logs',
  feedback:    'Feedback',
  testimonial: 'Share a Testimonial',
  referral:    'Refer a Friend',
  tickets:     'Tickets',
  remote:      'Remote support',
  privacy:     'Privacy',
};
const icons: Record<string, string> = {
  home:        '⌂',
  logs:        '≡',
  feedback:    '◇',
  testimonial: '★',
  referral:    '✉',
  tickets:     '▱',
  remote:      '↗',
  privacy:     '♢',
};
const feedbackCategoryMap: Record<string, SupportFeedbackCategory> = {
  Bug:              'bug',
  Idea:             'idea',
  Praise:           'praise',
  'Something else': 'other',
};
const errorParser = new SupportIpcErrorParser();
const section = ref('home');
const state = ref<State | null>(null);
const updateState = ref<UpdateState | null>(null);
const updateNoticeDismissed = ref(false);
const logs = ref<any[]>([]);
const remoteMessage = ref('');
const channelStatus = ref<{ connected: boolean; lastPongAt: number; reconnectAttempt: number } | null>(null);
const busy = ref(false);
const starringGitHub = ref(false);
const notice = ref('');
const signedIn = ref(true);
const cloudEnrolled = ref(false);
const cloudDisplayName = ref('');
const supportReachable = ref(true);
const supportEmail = ref('');
const unread = ref(0);
const feedbackBody = ref('');
const feedbackFiles = ref<Attachment[]>([]);
const feedbackKind = ref('Bug');
const subject = ref('');
const ticketBody = ref('');
const ticketFiles = ref<Attachment[]>([]);
const selectedTicket = ref('');
const replyBody = ref('');
const replyFiles = ref<Attachment[]>([]);
const dragging = ref(false);
// Templates auto-unwrap refs, so callers pass a list key and we look the ref up here.
const fileLists = { feedback: feedbackFiles, ticket: ticketFiles, reply: replyFiles };
type AttachmentList = keyof typeof fileLists;
// IPC uses structured clone, which cannot copy Vue's reactive proxies.
const plain = (list: Attachment[]) => list.map(({ name, path, size }) => ({ name, path, size }));
const sourceLabels: Record<string, [string, string]> = {
  desktop: ['App', 'Sulla Desktop main and window processes'],
  runtime: ['Runtime VM', 'Boot, disk and network'],
  containers: ['Containers', 'Sulla services and their health'],
  ai: ['AI connections', 'Claude, Codex and local models'],
};
const currentTicket = computed(() => state.value?.tickets.find(ticket => ticket.id === selectedTicket.value) || state.value?.tickets[0]);
const remoteCopy = computed(() => ({
  idle: ['Remote support is off', 'Request help when setup or Sulla is not working. Support can connect any time within 72 hours; you can end access whenever you like.'],
  waiting: ['Waiting for Sulla support', 'Your request is in the queue. You can close this window or restart Sulla; this state is saved locally.'],
  approval: ['Support is ready', `${ state.value?.remote.offeredBy || 'Sulla support' } can connect any time within 72 hours. You can end access whenever you like.`],
  connected: ['Support is connected', 'Every support action runs only inside the Sulla runtime and appears in the activity log below.'],
  ended: ['Remote support ended', 'Access has been removed. Nothing remains connected.'],
} as Record<string, [string, string]>)[state.value?.remote.status || 'idle']);

function navigate(value: string) {
  section.value = sections.includes(value as any) ? value : 'home';
  if (section.value === 'logs') { void loadLogs() }
}
function fromHash() { navigate(location.hash.slice(1).split('?')[0]) }
async function refresh() {
  state.value = await ipcRenderer.invoke('support:state');
  updateState.value = await ipcRenderer.invoke('support:update-status');
  const supportStatus = await ipcRenderer.invoke('support:cloud-status');
  supportReachable.value = supportStatus.reachable !== false;
  cloudEnrolled.value = Boolean(supportStatus.enrolled);
  signedIn.value = !supportReachable.value || !!(supportStatus.enrolled || supportStatus.guest);
  supportEmail.value = supportStatus.email || supportEmail.value;
  const resolvedName = typeof supportStatus.displayName === 'string' && supportStatus.displayName.trim()
    ? supportStatus.displayName.trim()
    : typeof supportStatus.name === 'string' && supportStatus.name.trim()
      ? supportStatus.name.trim()
      : '';
  if (resolvedName) cloudDisplayName.value = resolvedName;
  if (signedIn.value) {
    try { [state.value.tickets, unread.value] = await Promise.all([ipcRenderer.invoke('support:tickets'), ipcRenderer.invoke('support:unread')]); } catch (error) { notice.value = error instanceof Error ? error.message : String(error) }
  }
  if (!selectedTicket.value && state.value?.tickets[0]) { selectedTicket.value = state.value.tickets[0].id }
}
async function registerSupport() {
  busy.value=true; notice.value='';
  try { await ipcRenderer.invoke('support:register-guest',supportEmail.value); notice.value='This Mac is registered for support.'; await refresh() }
  catch(error){ notice.value=error instanceof Error?error.message:String(error) } finally { busy.value=false }
}
async function loadLogs() { logs.value = await ipcRenderer.invoke('support:logs') }
async function loadChannelStatus() { try { channelStatus.value = await ipcRenderer.invoke('support:remote-channel-status') } catch { /* ignore — polled again shortly */ } }
async function setSource(key: string, enabled: boolean) { try { state.value = await ipcRenderer.invoke('support:set-source', key, enabled); await loadLogs() } catch (error) { notice.value = error instanceof Error ? error.message : String(error) } }
function addFiles(list: AttachmentList, added: Attachment[]) { const target = fileLists[list]; const merged = [...target.value, ...added].filter((file, index, all) => all.findIndex(other => other.path === file.path) === index); if (merged.length > 10) notice.value = 'Only the first 10 attachments were kept.'; target.value = merged.slice(0, 10) }
async function choose(list: AttachmentList) { try { addFiles(list, await ipcRenderer.invoke('support:choose-files')) } catch (error) { notice.value = error instanceof Error ? error.message : String(error) } }
async function dropFiles(list: AttachmentList, event: DragEvent) {
  dragging.value = false;
  const paths = Array.from(event.dataTransfer?.files || [], file => webUtils.getPathForFile(file)).filter(Boolean);
  if (!paths.length) return;
  try { addFiles(list, await ipcRenderer.invoke('support:attach-paths', paths.slice(0, 10))) } catch (error) { notice.value = error instanceof Error ? error.message : String(error) }
}
function remove(list: AttachmentList, index: number) { fileLists[list].value.splice(index, 1) }
// Stop Electron from navigating to a file dropped outside a drop zone.
const blockStrayDrop = (event: DragEvent) => event.preventDefault();
async function submitFeedback() {
  busy.value = true;
  try {
    const category = feedbackCategoryMap[feedbackKind.value] || 'other';
    state.value = await ipcRenderer.invoke('support:add-feedback', {
      message:     feedbackBody.value,
      category,
      attachments: plain(feedbackFiles.value),
    });
    feedbackBody.value = ''; feedbackFiles.value = []; notice.value = 'Feedback sent to Sulla support.';
  } catch (error) { notice.value = errorParser.parse(error, 'Could not send feedback.').message } finally { busy.value = false }
}
async function starGitHub() {
  if (starringGitHub.value) return;
  starringGitHub.value = true;
  try {
    const result = await ipcRenderer.invoke('support:star-github') as GitHubStarRepoResult;
    notice.value = result?.starred
      ? 'Starred merchantprotocol/sulla-desktop on GitHub ★'
      : 'Opened GitHub — click Star to support Sulla';
  } catch (error) {
    notice.value = errorParser.parse(error, 'Could not star Sulla on GitHub right now.').message;
  } finally {
    starringGitHub.value = false;
  }
}
function onReferralProfileLoaded(profile: SupportReferralProfile) {
  if (!cloudDisplayName.value && profile?.referrerName?.trim()) {
    cloudDisplayName.value = profile.referrerName.trim();
  }
}
async function createTicket() {
  busy.value = true;
  try {
    state.value = await ipcRenderer.invoke('support:create-ticket', { subject: subject.value, body: ticketBody.value, attachments: plain(ticketFiles.value) });
    selectedTicket.value = state.value!.tickets[0].id; subject.value = ''; ticketBody.value = ''; ticketFiles.value = []; notice.value = 'Ticket sent to Sulla support.';
  } catch (error) { notice.value = error instanceof Error ? error.message : String(error) } finally { busy.value = false }
}
async function replyTicket() {
  if (!currentTicket.value) { return }
  busy.value = true;
  try {
    const updated = await ipcRenderer.invoke('support:reply-ticket', { ticketId: currentTicket.value.id, body: replyBody.value, attachments: plain(replyFiles.value) });
    const index = state.value!.tickets.findIndex(ticket => ticket.id === updated.id); if (index >= 0) state.value!.tickets[index] = updated;
    replyBody.value = ''; replyFiles.value = [];
  } catch (error) { notice.value = error instanceof Error ? error.message : String(error) } finally { busy.value = false }
}
async function remote(action: string) {
  busy.value = true; notice.value = '';
  try { state.value = await ipcRenderer.invoke('support:remote', action, action === 'request' ? remoteMessage.value : undefined); if (action === 'request') remoteMessage.value = ''; }
  catch (error) { notice.value = error instanceof Error ? error.message : String(error) }
  finally { busy.value = false }
}
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
async function setPrivacy(key: string, enabled: boolean) { try { state.value = await ipcRenderer.invoke('support:set-privacy', key, enabled) } catch (error) { notice.value = `Couldn't save that setting: ${ errorText(error) }` } }
async function installUpdate() { updateNoticeDismissed.value = false; await ipcRenderer.invoke('support:update-install') }
async function sendLogs() { try { const ticket = await ipcRenderer.invoke('support:send-logs', currentTicket.value?.id); notice.value = `Logs sent on ticket ${ ticket.id }.`; await refresh() } catch (error) { notice.value = error instanceof Error ? error.message : String(error) } }
async function downloadLogs() { try { if (await ipcRenderer.invoke('support:download-logs')) notice.value = 'Logs downloaded.' } catch (error) { notice.value = error instanceof Error ? error.message : String(error) } }
const onUpdateState = (_: unknown, value: UpdateState) => { updateState.value = value; updateNoticeDismissed.value = false };
const pretty = (value?: string) => value ? new Date(value).toLocaleString() : '';
const size = (value: number) => value < 1048576 ? `${ Math.max(1, Math.round(value / 1024)) } KB` : `${ (value / 1048576).toFixed(1) } MB`;
let timer: ReturnType<typeof setInterval>;
const onNavigate = (_: unknown, value: string) => navigate(value);
const onRemoteState = (_: unknown, remoteState: State['remote']) => { if (state.value) state.value.remote = remoteState };
onMounted(async() => { window.addEventListener('hashchange', fromHash); window.addEventListener('dragover', blockStrayDrop); window.addEventListener('drop', blockStrayDrop); ipcRenderer.on('support:navigate', onNavigate); ipcRenderer.on('support:remote-state', onRemoteState); ipcRenderer.on('updater:state', onUpdateState); fromHash(); await refresh(); timer = setInterval(() => { if (section.value === 'logs') { void loadLogs() } if (section.value === 'remote' && state.value?.remote.status === 'connected') { void loadChannelStatus() } }, 3000) });
onBeforeUnmount(() => { clearInterval(timer); window.removeEventListener('hashchange', fromHash); window.removeEventListener('dragover', blockStrayDrop); window.removeEventListener('drop', blockStrayDrop); ipcRenderer.removeListener('support:navigate', onNavigate); ipcRenderer.removeListener('support:remote-state', onRemoteState); ipcRenderer.removeListener('updater:state', onUpdateState) });
</script>

<template>
  <div class="shell">
    <aside>
      <nav>
        <a v-for="item in sections" :key="item" :href="`#${item}`" :class="{ on: section === item }">
          <span class="navicon">{{ icons[item] }}</span>{{ labels[item] }}
          <em v-if="item === 'tickets' && unread">{{ unread }}</em>
          <i v-if="item === 'remote' && state?.remote.status === 'connected'" class="live-dot" />
        </a>
      </nav>
      <div class="sidefoot">
        <div class="mini device">
          <h3><span class="navicon">▰</span>This Mac</h3>
          <div><span>Sulla Desktop</span><b>{{ updateState?.currentVersion || "—" }}</b></div>
          <div><span>Update channel</span><b class="channel" :class="{ nightly: updateState?.channel === 'nightly' }">{{ updateState?.channel === 'nightly' ? 'Nightly' : 'LTS' }}</b></div>
          <div><span>Runtime VM</span><b class="healthy">Healthy</b></div>
        </div>
        <button type="button" class="star-github-btn" :disabled="starringGitHub" @click="starGitHub">
          <span>{{ starringGitHub ? 'Opening GitHub…' : 'Star Sulla on GitHub ★' }}</span>
        </button>
        <div class="mini privacy-note"><span>🔒</span>Support never sees your Files, passwords or chats.</div>
      </div>
    </aside>

    <main v-if="state">
      <div v-if="!supportReachable" class="alert warn"><div><b>Can't reach Sulla support right now</b><span>You can keep filling out the forms. Sending will show a clear error until the connection returns.</span></div><button @click="refresh">Retry</button></div>
      <div v-else-if="!signedIn" class="alert warn"><div><b>Register this Mac for support</b><span>Enter an email so support can answer you. This works even when Sulla setup, the vault, or the runtime is unavailable.</span></div><input v-model="supportEmail" type="email" placeholder="you@example.com"><button :disabled="busy || !supportEmail.includes('@')" @click="registerSupport">Register</button></div>
      <div v-if="state.remote.status === 'connected'" class="connection"><i class="live-dot" /><b>{{ state.remote.offeredBy || 'Sulla support' }} is connected</b><span>Inside your Sulla runtime only · reconnects after restarts</span><button @click="remote('end')">End support</button></div>
      <div class="page">
        <div v-if="notice" class="notice">{{ notice }}<button @click="notice = ''">×</button></div>
        <div v-if="updateState && !updateNoticeDismissed && updateState.channel === 'nightly' && updateState.phase === 'downloaded'" class="update-toast nightly-toast">
          <span class="update-icon">☾</span><div><h2>Support moved you to the Nightly channel for a fix</h2><p><b>{{ updateState.availableVersion }}</b> is downloaded and signature-checked.</p><p>Restart takes about a minute. Support reconnects on its own; you won't need to approve again.</p></div><div class="toast-actions"><button @click="updateNoticeDismissed = true">Later</button><button class="primary" @click="installUpdate">↻ Restart to update</button></div>
        </div>
        <div v-else-if="updateState && !updateNoticeDismissed && updateState.lastUpdateResult?.newVersion === updateState.currentVersion && updateState.channel === 'nightly' && updateState.lastUpdateResult?.channel === 'nightly'" class="update-toast success-toast">
          <span class="update-icon">✓</span><div><h2>Updated to the fix build</h2><p>You're on <b>Nightly {{ updateState.currentVersion }}</b>. Support reconnected and is checking that everything works.</p></div><div class="toast-actions"><button @click="updateNoticeDismissed = true">Dismiss</button></div>
        </div>
        <div v-else-if="updateState && !updateNoticeDismissed && updateState.lastUpdateResult?.status === 'failed' && updateState.lastUpdateResult?.rolledBack" class="update-toast warning-toast">
          <span class="update-icon">!</span><div><h2>Update to {{ updateState.lastUpdateResult.newVersion }} failed and was rolled back</h2><p>You're back on <b>{{ updateState.currentVersion }}</b>. {{ updateState.lastUpdateResult.error || 'The new version did not become ready.' }} Read <code>~/Library/Logs/sulla-desktop/update-install.log</code> for the installer timeline.</p></div><div class="toast-actions"><button @click="updateNoticeDismissed = true">Dismiss</button></div>
        </div>
        <div v-else-if="updateState && !updateNoticeDismissed && updateState.channel === 'lts' && updateState.channel === 'nightly' && updateState.lastUpdateResult?.channel === 'nightly'" class="update-toast success-toast">
          <span class="update-icon">✓</span><div><h2>You're back on LTS</h2><p>The fix stays installed. You'll receive regular LTS updates automatically.</p></div><div class="toast-actions"><button class="primary" @click="updateNoticeDismissed = true">Done</button></div>
        </div>

        <section v-if="section === 'home'">
          <header><h1>Support Center</h1><p>Get help with Sulla Desktop. Everything here works even if setup didn't finish.</p></header>
          <div v-if="state.logging.lastErrorAt" class="alert warn"><div><b>Sulla hit an error at {{ pretty(state.logging.lastErrorAt) }}.</b><p>Logging turned on automatically for 24 hours so support can see what happened.</p></div><span class="push" /><a class="button" href="#logs">View logs</a><a class="button primary" href="#remote">Get remote help</a></div>
          <div class="tiles">
            <a href="#logs"><span class="tileicon">≡</span><h2>Logs</h2><p>See what Sulla is doing, turn logging on or off, and view redacted logs.</p><small><i class="dot warn-dot" />On automatically after an error</small></a>
            <a href="#feedback"><span class="tileicon">◇</span><h2>Send feedback</h2><p>Ideas, bugs or praise. Add screenshots or files.</p><small>Sent to Sulla support</small></a>
            <a href="#tickets"><span class="tileicon">▱</span><h2>Open a ticket</h2><p>Get a written answer and keep replies and attachments in one thread.</p><small><i class="dot accent-dot" />{{ state.tickets.length }} ticket(s)</small></a>
            <a href="#remote"><span class="tileicon">↗</span><h2>Remote support</h2><p>Let Sulla support diagnose your runtime after your approval.</p><small><i class="dot" :class="state.remote.status === 'connected' ? 'good-dot' : 'off-dot'" />{{ state.remote.status === 'idle' ? 'Not connected' : state.remote.status }}</small></a>
            <a href="#testimonial"><span class="tileicon">★</span><h2>Share a testimonial</h2><p>Tell others how Sulla helps you</p><small>Share your story with the community</small></a>
            <a href="#referral"><span class="tileicon">✉</span><h2>Refer a friend</h2><p>Send a personalized Sulla invite</p><small>Invite via email or referral link</small></a>
          </div>
          <div class="card privacy-card"><div class="cardhead"><span class="tileicon small">♢</span><h2>Privacy</h2><a href="#privacy">Review settings</a></div><div class="cardbody"><b>Error reports and support state stay separate from your vault.</b><p>Local support state lives in userData/support-state.json. No Files, chats, passwords or API keys are included.</p></div></div>
        </section>

        <section v-else-if="section === 'logs'">
          <header class="row"><div><h1>Logs</h1><p>Live logs from this Mac and your Sulla runtime. Credential-shaped fields are redacted.</p></div><div><button @click="loadLogs">Refresh</button> <button @click="sendLogs" :disabled="!signedIn">Send logs to support</button> <button class="primary" @click="downloadLogs">Download logs</button></div></header>
          <div class="alert"><span class="info">i</span><div><b>Logging turns on by itself after an error.</b><p>It stays on for 24 hours after the last error. Switch any source off at any time.</p></div></div>
          <div class="card"><div class="cardhead"><h2>Sources</h2><small v-if="state.logging.autoEnabledUntil">Auto-on until {{ pretty(state.logging.autoEnabledUntil) }}</small></div><div class="cardbody sources"><div v-for="(value, key) in sourceLabels" :key="key" class="source"><span class="sourceicon">{{ { desktop: 'S', runtime: 'VM', containers: '▦', ai: 'AI' }[key] }}</span><div><b>{{ value[0] }}</b><small>{{ value[1] }}</small></div><button class="toggle" :class="{ on: state.logging.sources[key] }" :aria-label="`Toggle ${value[0]}`" @click="setSource(key, !state.logging.sources[key])"><i /></button></div></div></div>
          <div class="terminal"><template v-if="logs.length"><div v-for="entry in logs" :key="entry.source + entry.name"><b>[{{ entry.source }} / {{ entry.name }}]</b>\n{{ entry.text }}</div></template><span v-else>No log entries found for enabled sources.</span></div>
        </section>

        <section v-else-if="section === 'feedback'">
          <header><h1>Send feedback</h1><p>Tell us what's working, what isn't, and what you wish Sulla did.</p></header>
          <div class="card form-card"><div class="cardbody">
            <label>What kind of feedback?</label><div class="chips"><button v-for="kind in ['Bug', 'Idea', 'Praise', 'Something else']" :key="kind" :class="{ on: feedbackKind === kind }" @click="feedbackKind = kind">{{ kind }}</button></div>
            <label>What would you like us to know?</label><textarea v-model="feedbackBody" maxlength="10000" placeholder="Tell us what happened or what could work better…" />
            <label>Attachments</label><button class="drop" :class="{ over: dragging }" @click="choose('feedback')" @dragenter.prevent="dragging = true" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="dropFiles('feedback', $event)"><b>＋</b><span>Drop files or <strong>choose files</strong></span></button>
            <div class="files"><div v-for="(file, index) in feedbackFiles" :key="file.path"><span class="fileicon">{{ file.name.split('.').pop()?.slice(0, 4).toUpperCase() }}</span><div><b>{{ file.name }}</b><small>{{ size(file.size) }}</small></div><button @click="remove('feedback', index)">×</button></div></div>
            <div class="actions"><small>Sent directly to Sulla support. No vault or runtime access.</small><a class="button" href="#home">Cancel</a><button class="primary" :disabled="busy || !feedbackBody.trim() || !signedIn" @click="submitFeedback">Send feedback</button></div>
          </div></div>
        </section>

        <SupportTestimonialPanel
          v-else-if="section === 'testimonial'"
          :cloud-enrolled="cloudEnrolled"
          :support-reachable="supportReachable"
          :default-name="cloudDisplayName"
          @notice="notice = $event"
          @refresh-auth="refresh"
        />

        <SupportReferralPanel
          v-else-if="section === 'referral'"
          :cloud-enrolled="cloudEnrolled"
          :support-reachable="supportReachable"
          @notice="notice = $event"
          @refresh-auth="refresh"
          @profile-loaded="onReferralProfileLoaded"
        />

        <section v-else-if="section === 'tickets'">
          <header class="row"><div><h1>Tickets</h1><p>Create a ticket and keep replies and attachments in one thread.</p></div><button class="primary" @click="selectedTicket = '__new'">Open a ticket</button></header>
          <div class="ticketgrid">
            <nav class="ticketlist"><button v-for="ticket in state.tickets" :key="ticket.id" :class="{ on: ticket.id === currentTicket?.id && selectedTicket !== '__new' }" @click="selectedTicket = ticket.id"><b>{{ ticket.subject }}</b><small>{{ ticket.id }} · {{ ticket.replies.length }} replies</small><span>Open</span></button><div v-if="!state.tickets.length" class="empty">No tickets yet.<br>Open one to start a thread.</div></nav>
            <form v-if="selectedTicket === '__new' || !currentTicket" @submit.prevent="createTicket"><h2>Open a ticket</h2><label>Subject</label><input v-model="subject" maxlength="160" placeholder="What do you need help with?"><label>What happened?</label><textarea v-model="ticketBody" maxlength="10000" placeholder="Describe the problem" /><button type="button" @click="choose('ticket')" @dragover.prevent @drop.prevent="dropFiles('ticket', $event)">＋ Attach files</button><div class="files"><div v-for="(file, index) in ticketFiles" :key="file.path"><b>{{ file.name }}</b><button type="button" @click="remove('ticket', index)">×</button></div></div><div class="actions"><button class="primary" :disabled="busy || !subject.trim() || !ticketBody.trim() || !signedIn">Open ticket</button></div></form>
            <article v-else class="thread"><div class="threadhead"><div><h2>{{ currentTicket.subject }}</h2><small>{{ currentTicket.id }} · opened {{ pretty(currentTicket.createdAt) }}</small></div><span class="pill">{{ currentTicket.status || 'open' }}</span></div><div class="message"><span class="avatar you">You</span><div><b>You <small>· {{ pretty(currentTicket.createdAt) }}</small></b><p>{{ currentTicket.body }}</p><div v-if="currentTicket.attachments.length" class="attachment">📎 {{ currentTicket.attachments.map(file => file.name).join(', ') }}</div></div></div><div v-for="reply in currentTicket.replies" :key="reply.id" class="message" :class="{ staff: reply.sender === 'support' }"><span class="avatar" :class="{ you: reply.sender !== 'support' }">{{ reply.sender === 'support' ? 'S' : 'You' }}</span><div><b>{{ reply.sender === 'support' ? 'Sulla support' : 'You' }} <small>· {{ pretty(reply.createdAt) }}</small></b><p>{{ reply.body }}</p><div v-if="reply.attachments.length" class="attachment">📎 {{ reply.attachments.map(file => file.name).join(', ') }}</div></div></div><div class="composer"><textarea v-model="replyBody" placeholder="Reply…" /><div><button @click="choose('reply')" @dragover.prevent @drop.prevent="dropFiles('reply', $event)">＋ Attach</button><button class="primary" :disabled="busy || !replyBody.trim()" @click="replyTicket">Reply</button></div></div></article>
          </div>
        </section>

        <section v-else-if="section === 'remote'">
          <header v-if="!['waiting', 'approval'].includes(state.remote.status)"><h1>Remote support</h1><p>A Sulla engineer connects to your Sulla runtime, finds the problem and fixes it with you watching.</p></header>
          <div class="remote" :class="state.remote.status">
            <div class="status"><span v-if="state.remote.status === 'waiting'" class="spinner" /><span v-else>{{ state.remote.status === 'connected' || state.remote.status === 'ended' ? '✓' : '↗' }}</span></div><h1>{{ remoteCopy[0] }}</h1><p>{{ remoteCopy[1] }}</p><small>{{ pretty(state.remote.endedAt || state.remote.approvedAt || state.remote.offeredAt || state.remote.requestedAt) }}</small>
            <div v-if="state.remote.status === 'waiting'" class="request card"><div><span>Request</span><b>{{ state.remote.message }}</b></div><div><span>Status</span><b class="queue"><i class="dot accent-dot" />In the queue</b></div></div>
            <div v-else-if="state.remote.status === 'approval'" class="request card"><div><span>Supporter</span><b>{{ state.remote.offeredBy || 'Sulla support' }}</b></div><div v-if="state.remote.message"><span>Message</span><b>{{ state.remote.message }}</b></div></div>
            <div class="scope"><div><h3 class="can">✓ Support can</h3><ul><li>Read Sulla's redacted logs</li><li>Diagnose and run commands inside your Sulla runtime VM</li><li>Check Sulla container health</li><li>Retry an AI connection</li></ul></div><div><h3 class="cant">× Support can't</h3><ul><li>Run anything on your Mac</li><li>Open your Files or chats</li><li>See passwords or the vault</li><li>Stay connected after you end it</li></ul></div></div>
            <div v-if="['idle', 'ended'].includes(state.remote.status)" class="request-form card"><label>What do you need help with?</label><textarea v-model="remoteMessage" maxlength="4000" placeholder="Describe what isn't working…" /></div><small v-if="state.remote.status === 'approval'">Access lasts for up to 72 hours and ends sooner when you click End support access. Support can reconnect after restarts during this period.</small><div class="actions center"><button v-if="['idle', 'ended'].includes(state.remote.status)" class="primary" :disabled="busy || !remoteMessage.trim() || !signedIn" @click="remote('request')">Request remote support</button><button v-else-if="state.remote.status === 'waiting'" class="danger" @click="remote('end')">Cancel request</button><template v-else-if="state.remote.status === 'approval'"><button class="primary" :disabled="busy" @click="remote('approve')">Approve</button><button :disabled="busy" @click="remote('end')">Decline</button></template><button v-else-if="state.remote.status === 'connected'" class="danger" @click="remote('end')">End support access</button></div><small v-if="state.remote.status === 'connected'">Approval expires {{ pretty(state.remote.expiresAt) }}. The grant and activity log are saved locally.</small><small v-if="state.remote.status === 'connected'">Channel: {{ channelStatus?.connected ? 'connected' : 'reconnecting' }}</small>
            <div v-if="state.remote.status === 'connected'" class="activity card"><div class="cardhead"><h2>Live support activity</h2><small>Every command is shown here</small></div><div v-if="!state.remote.activity.length" class="activity-empty">No support actions yet</div><details v-for="item in state.remote.activity" :key="item.id"><summary><i class="dot" :class="item.status === 'started' ? 'warn-dot' : item.status === 'succeeded' ? 'good-dot' : 'off-dot'" /><span><b>{{ item.summary }}</b><small>{{ pretty(item.startedAt) }} · {{ item.status.replace('_', ' ') }}</small></span><span>Details</span></summary><pre>{{ JSON.stringify({ tool: item.tool, arguments: item.inputSummary, durationMs: item.durationMs }, null, 2) }}</pre></details></div>
          </div>
        </section>

        <section v-else>
          <header><h1>Privacy</h1><p>See what support can collect. These controls never depend on the vault.</p></header>
          <div class="card settings"><div><span><b>Send error reports</b><small>Error message, stack trace, app version and OS. Never file contents, passwords, chats or API keys.</small></span><button class="toggle" :class="{ on: state.privacy.errorReports }" @click="setPrivacy('errorReports', !state.privacy.errorReports)"><i /></button></div><div><span><b>Share usage metrics</b><small>Setup milestones, versions and errors only, so support can see where setup stopped.</small></span><button class="toggle" :class="{ on: state.privacy.metricsConsent }" @click="setPrivacy('metricsConsent', !state.privacy.metricsConsent)"><i /></button></div><div><span><b>Attach logs to tickets automatically</b><small>Adds the last 30 minutes of locally redacted logs.</small></span><button class="toggle" :class="{ on: state.privacy.autoAttachLogs }" @click="setPrivacy('autoAttachLogs', !state.privacy.autoAttachLogs)"><i /></button></div></div>
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped>
:global(*){box-sizing:border-box}:global(html),:global(body),:global(#app){height:100%}:global(body){margin:0;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;color:var(--text-primary);background:var(--bg-page)}.shell{height:100%;display:grid;grid-template-columns:220px minmax(0,1fr);background:radial-gradient(800px 450px at 15% -10%,color-mix(in srgb, var(--accent) 10%, transparent),transparent 60%),var(--bg-page)}aside{min-height:0;padding:14px 12px 12px;border-right:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);background:var(--bg-glass);display:flex;flex-direction:column}aside nav{display:flex;flex-direction:column;gap:2px}aside nav a{display:flex;align-items:center;gap:10px;padding:6px 10px;border-radius:8px;color:var(--text-secondary);text-decoration:none;font-weight:500}aside nav a:hover{background:var(--bg-hover);color:var(--text-primary)}aside nav a.on{background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent);font-weight:600}.navicon{width:16px;text-align:center;color:currentColor;font-weight:700}.live-dot,.dot{width:7px;height:7px;border-radius:50%;background:var(--status-success);display:inline-block}.live-dot{margin-left:auto;box-shadow:0 0 0 3px color-mix(in srgb, var(--status-success) 13%, transparent)}aside em{margin-left:auto;background:var(--status-error);color:var(--text-on-accent);border-radius:8px;padding:0 6px;font-size:10px;font-style:normal}.sidefoot{margin-top:auto;display:grid;gap:8px}.mini{padding:11px 12px;border:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);border-radius:11px;background:var(--bg-elevated);font-size:11.5px;color:var(--text-secondary)}.mini h3{display:flex;gap:8px;align-items:center;margin:0 0 5px;font-size:12.5px;color:var(--text-primary)}.mini>div{display:grid;gap:1px;margin-top:7px}.mini b{color:var(--text-primary);overflow-wrap:anywhere;line-height:1.3}.channel.nightly{background:color-mix(in srgb, var(--accent) 12%, transparent);color:#6b4fbf!important}.update-toast{display:grid;grid-template-columns:auto 1fr;gap:12px;padding:16px;margin-bottom:16px;border:1px solid color-mix(in srgb, var(--accent) 28%, transparent);border-radius:12px;background:var(--bg-elevated);box-shadow:0 12px 30px -16px rgba(26,35,50,.35)}.update-toast p{margin:5px 0;color:var(--text-secondary)}.update-icon{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:color-mix(in srgb, var(--accent) 12%, transparent);color:#6b4fbf;font-size:20px}.success-toast .update-icon{background:color-mix(in srgb, var(--status-success) 13%, transparent);color:var(--status-success)}.toast-actions{grid-column:2;display:flex;justify-content:flex-end;gap:8px}.channel{padding:0 6px;border-radius:999px;background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent)!important}.healthy{color:var(--status-success)!important}.privacy-note{display:flex;gap:8px;align-items:center}.privacy-note span{flex:none}.star-github-btn{width:100%;padding:8px 10px;border-radius:10px;border:1px solid color-mix(in srgb, var(--accent) 30%, transparent);background:color-mix(in srgb, var(--accent) 10%, transparent);color:var(--accent);font-size:12px;font-weight:600;justify-content:center}.star-github-btn:hover:not(:disabled){background:color-mix(in srgb, var(--accent) 16%, transparent)}main{min-width:0;min-height:0;overflow-y:auto}.connection{height:42px;background:#1f6b4f;color:var(--text-on-accent);display:flex;align-items:center;gap:10px;padding:0 18px;position:sticky;top:0;z-index:3}.connection .live-dot{margin:0;background:var(--bg-surface)}.connection span{opacity:.85}.connection button{margin-left:auto;background:var(--bg-surface);color:#9b2929;border:0}.page{padding:24px 30px 70px;max-width:1100px}header{margin-bottom:18px}h1{font-size:22px;line-height:1.2;margin:0;letter-spacing:-.01em}h2{font-size:14px;margin:0}header p,.remote>p{color:var(--text-secondary);margin:4px 0 0}.row{display:flex;justify-content:space-between;align-items:flex-end}.tiles{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px}.tiles>a,.card,.form-card,form,.thread,.ticketlist{border:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);border-radius:12px;background:var(--bg-surface);box-shadow:0 1px 2px color-mix(in srgb, var(--text-primary) 4%, transparent),0 10px 30px -12px rgba(26,35,50,.12)}.tiles>a{min-height:145px;padding:16px;display:flex;flex-direction:column;color:inherit;text-decoration:none}.tileicon{width:34px;height:34px;border-radius:9px;background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent);display:grid;place-items:center;font-size:19px;margin-bottom:9px}.tileicon.small{width:25px;height:25px;font-size:14px;margin:0}.tiles h2{font-size:14px}.tiles p{margin:5px 0;color:var(--text-secondary)}.tiles small{display:flex;align-items:center;gap:7px;margin-top:auto;color:var(--text-muted)}.off-dot{background:#8a94a3}.warn-dot{background:var(--status-warning)}.accent-dot{background:var(--accent)}.good-dot{background:var(--status-success)}.card{margin-bottom:16px}.cardhead{min-height:48px;padding:12px 16px;border-bottom:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);display:flex;align-items:center;gap:9px}.cardhead>a,.cardhead>small{margin-left:auto;color:var(--accent);text-decoration:none}.cardbody{padding:16px}.cardbody>p,.privacy-card p{color:var(--text-secondary);margin:4px 0}.alert,.notice{display:flex;align-items:flex-start;gap:11px;padding:11px 14px;border:1px solid color-mix(in srgb, var(--accent) 34%, transparent);background:color-mix(in srgb, var(--accent) 11%, transparent);border-radius:10px;margin-bottom:16px;color:var(--text-secondary)}.alert.warn{border-color:color-mix(in srgb, var(--status-warning) 35%, transparent);background:color-mix(in srgb, var(--status-warning) 12%, transparent)}.alert p{margin:2px 0}.alert .push{margin-left:auto}.notice button{margin-left:auto;border:0;background:transparent}.info{width:17px;height:17px;border-radius:50%;display:grid;place-items:center;background:var(--accent);color:var(--text-on-accent);font-weight:700}.button,button{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 11px;border-radius:8px;border:1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);background:var(--bg-surface);color:var(--text-primary);font:inherit;text-decoration:none;cursor:pointer}.primary{background:var(--accent)!important;border-color:var(--accent)!important;color:var(--text-on-accent)!important}.danger{color:var(--status-error);border-color:rgba(185,28,28,.28)}button:disabled{opacity:.45;cursor:default}.sources{display:grid;grid-template-columns:1fr 1fr;gap:10px}.source{display:flex;align-items:center;gap:10px;border:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);border-radius:10px;padding:11px}.sourceicon{width:32px;height:32px;border-radius:8px;background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent);display:grid;place-items:center;font-size:10px;font-weight:700}.source>div{display:grid}.source small{color:var(--text-muted)}.toggle{width:34px;height:20px;border:0;border-radius:999px;padding:0;background:var(--bg-surface-hover);position:relative;margin-left:auto;flex:none}.toggle i{position:absolute;width:16px;height:16px;left:2px;top:2px;border-radius:50%;background:var(--bg-surface);box-shadow:0 1px 2px rgba(0,0,0,.25)}.toggle.on{background:var(--accent)}.toggle.on i{left:16px}.terminal{margin-top:14px;padding:14px;height:330px;overflow:auto;white-space:pre-wrap;background:var(--bg-surface-alt);color:var(--text-secondary);border-radius:10px;font:11.5px/1.6 ui-monospace,monospace}.terminal b{color:#70b5d3}.form-card{max-width:800px}.form-card label,form label{display:block;font-weight:600;margin:14px 0 6px}.chips{display:flex;gap:7px}.chips button{border-radius:999px;color:var(--text-secondary)}.chips button.on{border-color:var(--accent);background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent);font-weight:600}textarea,input{width:100%;border:1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);border-radius:9px;background:var(--bg-surface);padding:9px 11px;font:inherit;outline:0}textarea:focus,input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb, var(--accent) 11%, transparent)}textarea{min-height:115px;resize:vertical}.drop{width:100%;min-height:76px;border:1.5px dashed color-mix(in srgb, var(--text-primary) 18%, transparent);display:flex;flex-direction:column;background:var(--bg-surface);color:var(--text-muted)}.drop b{font-size:18px}.drop strong{color:var(--accent)}.drop.over{border-color:var(--accent);background:color-mix(in srgb, var(--accent) 7%, transparent)}.drop>*{pointer-events:none}.files{display:grid;gap:6px;margin-top:10px}.files>div{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);border-radius:9px}.files>div>div{display:grid}.files button{margin-left:auto;border:0}.fileicon{width:30px;height:30px;border-radius:7px;background:color-mix(in srgb, var(--accent) 12%, transparent);color:#6b4fbf;display:grid;place-items:center;font-size:9px;font-weight:700}.actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:16px}.actions>small{margin-right:auto}.actions.center{justify-content:center}.actions.center>small{margin:0}small{color:var(--text-muted)}.ticketgrid{display:grid;grid-template-columns:280px minmax(0,1fr);gap:16px;align-items:start}.ticketlist{padding:8px;display:grid;gap:4px}.ticketlist button{border:0;text-align:left;display:grid;gap:3px;position:relative}.ticketlist button.on{background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent)}.ticketlist button span{position:absolute;right:8px;top:8px;font-size:10px;border-radius:999px;padding:1px 6px;background:color-mix(in srgb, var(--accent) 11%, transparent)}.empty{padding:36px 15px;text-align:center;color:var(--text-muted)}form{padding:20px}.thread{overflow:hidden}.threadhead{display:flex;justify-content:space-between;padding:14px 16px;border-bottom:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent)}.pill{font-size:11px;padding:2px 8px;border-radius:999px;background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent);height:max-content}.message{display:flex;gap:10px;margin:16px}.message>div{flex:1;border:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);border-radius:11px;padding:12px 14px}.message.staff>div{background:color-mix(in srgb, var(--accent) 7%, transparent)}.message p{white-space:pre-wrap;margin:6px 0}.avatar{width:30px;height:30px;border-radius:50%;display:grid;place-items:center;background:var(--accent);color:var(--text-on-accent);font-size:10px;font-weight:700;flex:none}.avatar.you{background:#6b4fbf}.attachment{font-size:12px;color:var(--text-secondary)}.composer{margin:16px;border:1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);border-radius:10px;overflow:hidden}.composer textarea{border:0;box-shadow:none;min-height:72px}.composer>div{padding:8px 10px;border-top:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);display:flex;justify-content:space-between}.remote{text-align:center;max-width:790px;margin:0 auto}.remote.waiting{max-width:600px;padding-top:45px}.status{margin:0 auto 16px;width:54px;height:54px;border-radius:50%;display:grid;place-items:center;background:color-mix(in srgb, var(--accent) 11%, transparent);color:var(--accent);font-size:22px}.remote.connected .status,.remote.ended .status{background:color-mix(in srgb, var(--status-success) 13%, transparent);color:var(--status-success)}.scope{display:grid;grid-template-columns:1fr 1fr;gap:12px;text-align:left;margin-top:20px}.scope>div{padding:13px 16px;border:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);border-radius:10px;background:var(--bg-surface)}.scope h3{margin:0;font-size:13px}.scope .can{color:var(--status-success)}.scope .cant{color:var(--status-error)}.scope ul{padding-left:18px;color:var(--text-secondary);line-height:1.8}.spinner{width:27px;height:27px;border:3px solid color-mix(in srgb, var(--accent) 20%, transparent);border-top-color:var(--accent);border-radius:50%;animation:spin 1s linear infinite}.request{margin:20px auto 0;text-align:left;padding:16px}.request>div{display:grid;grid-template-columns:100px 1fr;margin:5px}.request span{color:var(--text-muted)}.queue{color:var(--accent);display:flex;align-items:center;gap:7px}.settings>div{padding:17px;display:flex;gap:14px;border-bottom:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent)}.request-form{padding:16px;margin-top:18px;text-align:left}.request-form label{display:block;font-weight:600;margin-bottom:6px}.activity{margin-top:20px;text-align:left}.activity-empty{padding:30px 16px;text-align:center;color:var(--text-muted)}.activity details{border-top:1px solid color-mix(in srgb, var(--text-primary) 9%, transparent)}.activity summary{display:flex;align-items:center;gap:10px;padding:12px 16px;cursor:pointer}.activity summary span:nth-child(2){display:grid;flex:1}.activity summary span:last-child{color:var(--accent)}.activity pre{margin:0 16px 14px;padding:12px;overflow:auto;border-radius:8px;background:var(--bg-surface-alt);color:var(--text-secondary);font:11px/1.5 ui-monospace,monospace}.settings>div:last-child{border:0}.settings span{display:grid;flex:1}.settings small{margin-top:3px}.settings .toggle{align-self:center}@keyframes spin{to{transform:rotate(360deg)}}@media(max-width:900px){.shell{grid-template-columns:190px minmax(0,1fr)}.page{padding:22px}.ticketgrid{grid-template-columns:1fr}.sources{grid-template-columns:1fr}}@media(max-width:680px){.shell{grid-template-columns:150px minmax(0,1fr)}.page{padding:18px 14px 50px}.scope{grid-template-columns:1fr}.connection span{display:none}}
</style>
