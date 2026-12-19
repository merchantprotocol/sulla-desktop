<!-- Sulla Desktop · https://sulladesktop.com | Copyright (c) 2025-2026 Merchant Protocol LLC. | SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ipcRenderer } from 'electron';

import type {
  SendReferralResult,
  SupportReferralProfile,
  SupportReferralRecord,
} from '@pkg/main/support/SupportReferralService';
import { SupportIpcErrorParser } from '@pkg/components/support/supportIpcError';

const props = defineProps<{
  cloudEnrolled:    boolean;
  supportReachable: boolean;
}>();

const emit = defineEmits<{
  (event: 'notice', message: string): void;
  (event: 'refresh-auth'): void;
  (event: 'profile-loaded', profile: SupportReferralProfile): void;
}>();

const errorParser = new SupportIpcErrorParser();
const profile = ref<SupportReferralProfile | null>(null);
const loadingProfile = ref(false);
const sending = ref(false);
const requiresCloudSignIn = ref(false);
const profileError = ref('');
const formError = ref('');
const formSuccess = ref('');
const copied = ref(false);

const recipientName = ref('');
const recipientEmail = ref('');
const note = ref('');
const copyTimer = ref<ReturnType<typeof setTimeout> | null>(null);

watch(() => props.cloudEnrolled, (enrolled) => {
  if (enrolled && requiresCloudSignIn.value) {
    requiresCloudSignIn.value = false;
    void loadProfile();
  }
});

const remainingToday = computed(() => profile.value?.remainingToday ?? 0);
const previewReferrerName = computed(() => profile.value?.referrerName?.trim() || 'Your friend');
const previewReferrerEmail = computed(() => profile.value?.referrerEmail?.trim() || 'you@example.com');
const previewRecipientName = computed(() => recipientName.value.trim() || 'Friend');
const previewReferralUrl = computed(() => profile.value?.referralUrl?.trim() || 'https://sulladesktop.com');
const trimmedNote = computed(() => note.value.trim());
const canSend = computed(() =>
  !sending.value &&
  props.supportReachable &&
  !requiresCloudSignIn.value &&
  Boolean(profile.value) &&
  remainingToday.value > 0 &&
  recipientName.value.trim().length > 0 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail.value.trim()),
);

function prettyDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

async function loadProfile(): Promise<void> {
  if (!props.supportReachable) return;
  loadingProfile.value = true;
  profileError.value = '';
  try {
    const loaded = await ipcRenderer.invoke('support:referral-profile') as SupportReferralProfile;
    profile.value = loaded;
    requiresCloudSignIn.value = false;
    emit('profile-loaded', loaded);
  } catch (error) {
    const parsed = errorParser.parse(error, 'Could not load your referral profile.');
    if (parsed.isGuestOrAuthError) {
      requiresCloudSignIn.value = true;
      profile.value = null;
    } else {
      profileError.value = parsed.message;
    }
  } finally {
    loadingProfile.value = false;
  }
}

async function copyReferralLink(): Promise<void> {
  const url = profile.value?.referralUrl;
  if (!url) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = url;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    copied.value = true;
    emit('notice', 'Referral link copied to clipboard.');
    if (copyTimer.value) clearTimeout(copyTimer.value);
    copyTimer.value = setTimeout(() => { copied.value = false }, 2500);
  } catch {
    emit('notice', 'Could not copy link automatically. Select and copy it from the box.');
  }
}

async function sendReferral(): Promise<void> {
  if (!canSend.value) return;
  sending.value = true;
  formError.value = '';
  formSuccess.value = '';
  try {
    const payload: Record<string, unknown> = {
      recipientName:  recipientName.value.trim(),
      recipientEmail: recipientEmail.value.trim(),
    };
    if (trimmedNote.value) payload.note = trimmedNote.value;
    if (profile.value?.referrerName?.trim()) payload.referrerName = profile.value.referrerName.trim();

    const result = await ipcRenderer.invoke('support:send-referral', payload) as SendReferralResult;
    if (profile.value) {
      const sent: SupportReferralRecord = result.referral;
      const existing = profile.value.referrals.filter((item) => item.id !== sent.id);
      profile.value = {
        ...profile.value,
        remainingToday: result.remainingToday,
        referrals:      [sent, ...existing],
      };
    }
    formSuccess.value = `Referral invite sent to ${ result.referral.recipientName } (${ result.referral.recipientEmail }).`;
    emit('notice', formSuccess.value);
    recipientName.value = '';
    recipientEmail.value = '';
    note.value = '';
    void loadProfile();
  } catch (error) {
    const parsed = errorParser.parse(error, 'Could not send the referral email.');
    if (parsed.isGuestOrAuthError) {
      requiresCloudSignIn.value = true;
    } else {
      if (parsed.isRateLimited && profile.value) {
        profile.value = { ...profile.value, remainingToday: 0 };
      }
      formError.value = parsed.message;
    }
  } finally {
    sending.value = false;
  }
}

function refreshAuth(): void {
  emit('refresh-auth');
  void loadProfile();
}

onMounted(() => {
  void loadProfile();
});

onBeforeUnmount(() => {
  if (copyTimer.value) clearTimeout(copyTimer.value);
});
</script>

<template>
  <section class="funnel">
    <header>
      <h1>Refer a friend</h1>
      <p>Send a personalized invitation to Sulla Desktop or share your referral link directly.</p>
    </header>

    <div v-if="requiresCloudSignIn" class="callout card">
      <div class="callout-icon">✉</div>
      <div class="callout-copy">
        <h2>Sulla Cloud sign-in required</h2>
        <p>Sending referral invites requires a signed-in Sulla Cloud account so recipients know who invited them and invites stay protected against abuse.</p>
        <p class="callout-hint">Sign in under <b>Profile → My Account</b>, then refresh this page.</p>
      </div>
      <button type="button" class="primary" :disabled="loadingProfile" @click="refreshAuth">
        {{ loadingProfile ? 'Checking…' : 'Refresh status' }}
      </button>
    </div>

    <template v-else>
      <div class="card profile-card">
        <div class="cardhead">
          <h2>Your referral profile</h2>
          <span v-if="profile" class="pill" :class="{ warn: remainingToday === 0 }">
            {{ remainingToday }} left today
          </span>
          <button type="button" class="compact-btn" :disabled="loadingProfile" @click="loadProfile">
            {{ loadingProfile ? 'Refreshing…' : 'Refresh' }}
          </button>
        </div>
        <div class="cardbody">
          <div v-if="profileError" class="inline-error">{{ profileError }}</div>
          <div v-else-if="loadingProfile && !profile" class="empty">Loading your referral profile…</div>
          <div v-else-if="profile" class="profile-grid">
            <div class="profile-row">
              <span class="profile-label">From</span>
              <b>
                {{ profile.referrerName || profile.referrerEmail }}
                <template v-if="profile.referrerName && profile.referrerEmail">
                  ({{ profile.referrerEmail }})
                </template>
              </b>
            </div>
            <div class="profile-row">
              <span class="profile-label">Your referral link</span>
              <div class="link-row">
                <code class="ref-url">{{ profile.referralUrl }}</code>
                <button type="button" class="compact-btn" @click="copyReferralLink">
                  {{ copied ? 'Copied ✓' : 'Copy link' }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="card form-card">
        <div class="cardbody">
          <div class="two-col">
            <div>
              <label for="referral-name">Friend's name</label>
              <input
                id="referral-name"
                v-model="recipientName"
                type="text"
                maxlength="120"
                placeholder="Alex Rivera"
              >
            </div>
            <div>
              <label for="referral-email">Friend's email</label>
              <input
                id="referral-email"
                v-model="recipientEmail"
                type="email"
                maxlength="254"
                placeholder="alex@example.com"
              >
            </div>
          </div>

          <div class="field-header">
            <label for="referral-note">Personal note (optional)</label>
            <small>{{ note.length }} / 1,000</small>
          </div>
          <textarea
            id="referral-note"
            v-model="note"
            maxlength="1000"
            placeholder="Thought you'd love this for automating your daily research and inbox workflows…"
          />

          <details class="email-preview">
            <summary>Live email preview</summary>
            <div class="preview-body">
              <div class="preview-subject">
                <span>Subject:</span>
                <b>{{ previewReferrerName }} invited you to try Sulla Desktop</b>
              </div>
              <div class="preview-card">
                <p class="preview-greeting">Hi {{ previewRecipientName }},</p>
                <p>
                  <b>{{ previewReferrerName }}</b> ({{ previewReferrerEmail }}) invited you to try Sulla Desktop — an autonomous AI workspace and browser built to run on your machine.
                </p>
                <blockquote v-if="trimmedNote" class="preview-note">{{ trimmedNote }}</blockquote>
                <div class="preview-cta-wrap">
                  <a
                    class="preview-cta"
                    :href="previewReferralUrl"
                    rel="noopener noreferrer"
                    @click.prevent
                  >Try Sulla Desktop</a>
                  <small class="preview-url">{{ previewReferralUrl }}</small>
                </div>
                <p class="preview-footer">
                  This is a one-time personal invitation sent at {{ previewReferrerName }}'s request. You haven't been added to any mailing list.
                </p>
              </div>
            </div>
          </details>

          <div v-if="formSuccess" class="inline-success">{{ formSuccess }}</div>
          <div v-if="formError" class="inline-error">{{ formError }}</div>

          <div class="actions">
            <small v-if="profile && remainingToday === 0" class="warn">
              Daily referral limit reached. You can still share your referral link above.
            </small>
            <small v-else>Sent as a one-time personal invite from Sulla Cloud.</small>
            <a class="button" href="#home">Cancel</a>
            <button type="button" class="primary" :disabled="!canSend" @click="sendReferral">
              {{ sending ? 'Sending…' : 'Send referral email' }}
            </button>
          </div>
        </div>
      </div>

      <div class="card history-card">
        <div class="cardhead">
          <h2>Sent referrals</h2>
          <small v-if="profile" class="push">{{ profile.referrals.length }} sent</small>
        </div>
        <div class="cardbody">
          <div v-if="!profile || !profile.referrals.length" class="empty">
            No referral emails sent yet. Invite a friend above or copy your referral link.
          </div>
          <div v-else class="sent-list">
            <div v-for="item in profile.referrals" :key="item.id || item.recipientEmail + item.sentAt" class="sent-row">
              <div>
                <b>{{ item.recipientName }}</b>
                <small>{{ item.recipientEmail }}</small>
              </div>
              <span class="pill">{{ item.status || 'sent' }}</span>
              <small class="sent-date">{{ prettyDate(item.sentAt) }}</small>
            </div>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.funnel { max-width: 820px; }
header { margin-bottom: 18px; }
header h1 { font-size: 22px; line-height: 1.2; margin: 0; letter-spacing: -.01em; }
header p { color: var(--text-secondary); margin: 4px 0 0; }
.card {
  border: 1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);
  border-radius: 12px;
  background: var(--bg-surface);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--text-primary) 4%, transparent), 0 10px 30px -12px rgba(26, 35, 50, .12);
  margin-bottom: 16px;
}
.cardhead {
  min-height: 48px;
  padding: 12px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);
  display: flex;
  align-items: center;
  gap: 9px;
}
.cardhead h2 { font-size: 14px; margin: 0; }
.cardhead > .pill { margin-left: auto; }
.cardhead > .push { margin-left: auto; }
.cardbody { padding: 16px; }
.callout {
  padding: 18px;
  display: flex;
  align-items: flex-start;
  gap: 14px;
}
.callout-icon {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
  display: grid;
  place-items: center;
  font-size: 19px;
  flex: none;
}
.callout-copy { flex: 1; }
.callout-copy h2 { font-size: 15px; margin: 0 0 4px; }
.callout-copy p { margin: 4px 0; color: var(--text-secondary); }
.callout-hint { font-size: 12px; color: var(--text-muted); }
.profile-grid { display: grid; gap: 12px; }
.profile-row { display: grid; gap: 4px; }
.profile-label { font-size: 11.5px; color: var(--text-muted); text-transform: uppercase; letter-spacing: .04em; }
.link-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ref-url {
  flex: 1;
  min-width: 220px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 10%, transparent);
  background: var(--bg-surface-alt);
  color: var(--text-primary);
  font: 12px/1.4 ui-monospace, monospace;
  overflow-wrap: anywhere;
}
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.field-header { display: flex; align-items: baseline; justify-content: space-between; margin: 14px 0 6px; }
.field-header label { margin: 0; }
label { display: block; font-weight: 600; margin: 0 0 6px; }
textarea, input[type="text"], input[type="email"] {
  width: 100%;
  border: 1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);
  border-radius: 9px;
  background: var(--bg-surface);
  color: var(--text-primary);
  padding: 9px 11px;
  font: inherit;
  outline: 0;
}
textarea:focus, input[type="text"]:focus, input[type="email"]:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 11%, transparent);
}
textarea { min-height: 92px; resize: vertical; }
.email-preview {
  margin-top: 14px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 10%, transparent);
  border-radius: 10px;
  background: var(--bg-elevated);
}
.email-preview summary {
  padding: 10px 14px;
  font-weight: 600;
  color: var(--text-primary);
  cursor: pointer;
  user-select: none;
}
.preview-body {
  padding: 0 14px 14px;
  border-top: 1px solid color-mix(in srgb, var(--text-primary) 8%, transparent);
}
.preview-subject {
  display: flex;
  gap: 8px;
  padding: 10px 0;
  font-size: 12.5px;
  color: var(--text-secondary);
}
.preview-card {
  padding: 14px 16px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);
  background: var(--bg-surface);
  color: var(--text-secondary);
}
.preview-card p { margin: 0 0 10px; }
.preview-greeting { color: var(--text-primary); font-weight: 600; }
.preview-note {
  margin: 10px 0 12px;
  padding: 10px 12px;
  border-left: 3px solid var(--accent);
  border-radius: 0 8px 8px 0;
  background: var(--bg-surface-alt);
  color: var(--text-primary);
  white-space: pre-wrap;
}
.preview-cta-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; margin: 12px 0; }
.preview-cta {
  display: inline-block;
  padding: 7px 14px;
  border-radius: 8px;
  background: var(--accent);
  color: var(--text-on-accent);
  font-weight: 600;
  font-size: 12.5px;
  text-decoration: none;
  cursor: default;
}
.preview-url { font-family: ui-monospace, monospace; font-size: 11px; overflow-wrap: anywhere; }
.preview-footer { margin-bottom: 0 !important; font-size: 11.5px; color: var(--text-muted); }
.inline-error {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--status-error) 35%, transparent);
  background: color-mix(in srgb, var(--status-error) 10%, transparent);
  color: var(--status-error);
  font-size: 12.5px;
}
.inline-success {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--status-success) 35%, transparent);
  background: color-mix(in srgb, var(--status-success) 10%, transparent);
  color: var(--status-success);
  font-size: 12.5px;
}
.actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 16px; }
.actions > small { margin-right: auto; }
small { color: var(--text-muted); }
small.warn { color: var(--status-warning); }
.button, button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);
  background: var(--bg-surface);
  color: var(--text-primary);
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.compact-btn { padding: 4px 10px; font-size: 12px; }
.primary {
  background: var(--accent) !important;
  border-color: var(--accent) !important;
  color: var(--text-on-accent) !important;
}
button:disabled { opacity: .45; cursor: default; }
.pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 11%, transparent);
  color: var(--accent);
}
.pill.warn {
  background: color-mix(in srgb, var(--status-warning) 16%, transparent);
  color: var(--status-warning);
}
.sent-list { display: grid; gap: 8px; }
.sent-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);
  border-radius: 9px;
  background: var(--bg-elevated);
}
.sent-row > div { display: grid; gap: 1px; margin-right: auto; }
.sent-date { min-width: 120px; text-align: right; }
.empty { padding: 20px 8px; text-align: center; color: var(--text-muted); }
@media (max-width: 680px) {
  .two-col { grid-template-columns: 1fr; }
  .callout { flex-direction: column; }
  .sent-row { flex-wrap: wrap; }
  .sent-date { min-width: 0; text-align: left; }
}
</style>
