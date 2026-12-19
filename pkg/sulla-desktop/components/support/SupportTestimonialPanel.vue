<!-- Sulla Desktop · https://sulladesktop.com | Copyright (c) 2025-2026 Merchant Protocol LLC. | SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ipcRenderer } from 'electron';

import type { GitHubStarRepoResult } from '@pkg/agent/tools/github/GitHubStarRepoService';
import type { SupportTestimonial } from '@pkg/main/support/SupportTestimonialService';
import { SupportIpcErrorParser } from '@pkg/components/support/supportIpcError';

const props = defineProps<{
  cloudEnrolled:     boolean;
  supportReachable:  boolean;
  defaultName?:      string;
}>();

const emit = defineEmits<{
  (event: 'notice', message: string): void;
  (event: 'refresh-auth'): void;
}>();

const errorParser = new SupportIpcErrorParser();
const rating = ref<number | null>(5);
const quote = ref('');
const displayName = ref(props.defaultName || '');
const nameEdited = ref(false);
const roleOrCompany = ref('');
const allowPublicUse = ref(true);

const loadingList = ref(false);
const submitting = ref(false);
const starringGitHub = ref(false);
const requiresCloudSignIn = ref(false);
const formError = ref('');
const listError = ref('');
const starFeedback = ref('');
const submittedTestimonial = ref<SupportTestimonial | null>(null);
const testimonials = ref<SupportTestimonial[]>([]);

watch(() => props.defaultName, (next) => {
  if (!nameEdited.value && next && !displayName.value.trim()) {
    displayName.value = next;
  }
});

watch(() => props.cloudEnrolled, (enrolled) => {
  if (enrolled && requiresCloudSignIn.value) {
    requiresCloudSignIn.value = false;
    void loadTestimonials();
  }
});

const trimmedQuoteLength = computed(() => quote.value.trim().length);
const quoteTooShort = computed(() => trimmedQuoteLength.value > 0 && trimmedQuoteLength.value < 10);
const canSubmit = computed(() =>
  !submitting.value &&
  props.supportReachable &&
  !requiresCloudSignIn.value &&
  trimmedQuoteLength.value >= 10 &&
  trimmedQuoteLength.value <= 4000,
);

function prettyDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function starsLabel(value: number | null): string {
  if (!value || value < 1) return '';
  const clamped = Math.min(5, Math.max(1, Math.round(value)));
  return '★'.repeat(clamped) + '☆'.repeat(5 - clamped);
}

function onNameInput(): void {
  nameEdited.value = true;
}

async function loadTestimonials(): Promise<void> {
  if (!props.supportReachable) return;
  loadingList.value = true;
  listError.value = '';
  try {
    const result = await ipcRenderer.invoke('support:list-testimonials') as { testimonials?: SupportTestimonial[] };
    testimonials.value = Array.isArray(result?.testimonials) ? result.testimonials : [];
    requiresCloudSignIn.value = false;
  } catch (error) {
    const parsed = errorParser.parse(error, 'Could not load your testimonials.');
    if (parsed.isGuestOrAuthError) {
      requiresCloudSignIn.value = true;
      testimonials.value = [];
    } else {
      listError.value = parsed.message;
    }
  } finally {
    loadingList.value = false;
  }
}

async function submitTestimonial(): Promise<void> {
  if (!canSubmit.value) return;
  submitting.value = true;
  formError.value = '';
  starFeedback.value = '';
  try {
    const payload: Record<string, unknown> = {
      quote:          quote.value.trim(),
      allowPublicUse: allowPublicUse.value,
    };
    if (rating.value !== null) payload.rating = rating.value;
    if (displayName.value.trim()) payload.displayName = displayName.value.trim();
    if (roleOrCompany.value.trim()) payload.roleOrCompany = roleOrCompany.value.trim();

    const result = await ipcRenderer.invoke('support:submit-testimonial', payload) as { testimonial: SupportTestimonial };
    submittedTestimonial.value = result.testimonial;
    testimonials.value = [
      result.testimonial,
      ...testimonials.value.filter((item) => item.id !== result.testimonial.id),
    ];
    quote.value = '';
    roleOrCompany.value = '';
    emit('notice', 'Thank you — your testimonial has been submitted.');
  } catch (error) {
    const parsed = errorParser.parse(error, 'Could not submit your testimonial.');
    if (parsed.isGuestOrAuthError) {
      requiresCloudSignIn.value = true;
    } else {
      formError.value = parsed.message;
    }
  } finally {
    submitting.value = false;
  }
}

async function starSullaOnGitHub(): Promise<void> {
  if (starringGitHub.value) return;
  starringGitHub.value = true;
  starFeedback.value = '';
  try {
    const result = await ipcRenderer.invoke('support:star-github') as GitHubStarRepoResult;
    const message = result?.starred
      ? 'Starred merchantprotocol/sulla-desktop on GitHub ★'
      : 'Opened GitHub — click Star to support Sulla';
    starFeedback.value = message;
    emit('notice', message);
  } catch (error) {
    const parsed = errorParser.parse(error, 'Could not star Sulla on GitHub right now.');
    starFeedback.value = parsed.message;
    emit('notice', parsed.message);
  } finally {
    starringGitHub.value = false;
  }
}

function startAnother(): void {
  submittedTestimonial.value = null;
  starFeedback.value = '';
  formError.value = '';
}

function refreshAuth(): void {
  emit('refresh-auth');
  void loadTestimonials();
}

onMounted(() => {
  void loadTestimonials();
});
</script>

<template>
  <section class="funnel">
    <header>
      <h1>Share a testimonial</h1>
      <p>Tell others how Sulla Desktop helps your daily work. Your feedback helps new users discover Sulla.</p>
    </header>

    <div v-if="requiresCloudSignIn" class="callout card">
      <div class="callout-icon">★</div>
      <div class="callout-copy">
        <h2>Sulla Cloud sign-in required</h2>
        <p>Testimonials are linked to your Sulla Cloud account so we can verify attribution and show your submission history. Guest support only covers feedback, logs, and tickets.</p>
        <p class="callout-hint">Sign in under <b>Profile → My Account</b>, then refresh this page.</p>
      </div>
      <button type="button" class="primary" :disabled="loadingList" @click="refreshAuth">
        {{ loadingList ? 'Checking…' : 'Refresh status' }}
      </button>
    </div>

    <template v-else>
      <div v-if="submittedTestimonial" class="card confirmation-card">
        <div class="cardhead">
          <span class="badge-ok">✓ Submitted</span>
          <h2>Thank you for sharing your story</h2>
          <span class="pill">{{ submittedTestimonial.status }}</span>
        </div>
        <div class="cardbody">
          <div v-if="submittedTestimonial.rating" class="stars-display" :aria-label="`${submittedTestimonial.rating} out of 5 stars`">
            {{ starsLabel(submittedTestimonial.rating) }}
          </div>
          <blockquote class="submitted-quote">{{ submittedTestimonial.quote }}</blockquote>
          <div class="meta-line">
            <span v-if="submittedTestimonial.displayName"><b>{{ submittedTestimonial.displayName }}</b></span>
            <span v-if="submittedTestimonial.roleOrCompany"> · {{ submittedTestimonial.roleOrCompany }}</span>
            <span> · {{ submittedTestimonial.allowPublicUse ? 'Public featuring allowed' : 'Private (internal only)' }}</span>
          </div>
          <div v-if="starFeedback" class="inline-info">{{ starFeedback }}</div>
          <div class="actions">
            <button type="button" @click="startAnother">Write another testimonial</button>
            <button type="button" class="primary" :disabled="starringGitHub" @click="starSullaOnGitHub">
              {{ starringGitHub ? 'Opening GitHub…' : 'Also star Sulla on GitHub ★' }}
            </button>
          </div>
        </div>
      </div>

      <div v-else class="card form-card">
        <div class="cardbody">
          <label>Rating (optional)</label>
          <div class="star-picker" role="radiogroup" aria-label="Star rating">
            <button
              v-for="value in [1, 2, 3, 4, 5]"
              :key="value"
              type="button"
              class="star-btn"
              :class="{ active: rating !== null && value <= rating }"
              :aria-pressed="rating === value"
              :aria-label="`${value} ${value === 1 ? 'star' : 'stars'}`"
              @click="rating = value"
            >★</button>
            <span class="star-caption">{{ rating ? `${rating} / 5` : 'No rating selected' }}</span>
            <button v-if="rating !== null" type="button" class="link-btn" @click="rating = null">Clear</button>
          </div>

          <div class="field-header">
            <label for="testimonial-quote">Your testimonial</label>
            <small :class="{ warn: quoteTooShort }">
              {{ trimmedQuoteLength }} / 4,000<span v-if="quoteTooShort"> · at least 10 characters</span>
            </small>
          </div>
          <textarea
            id="testimonial-quote"
            v-model="quote"
            maxlength="4000"
            placeholder="What changed for you after using Sulla Desktop? What workflow or task did it save you time on?"
          />

          <div class="two-col">
            <div>
              <label for="testimonial-name">Your name</label>
              <input
                id="testimonial-name"
                v-model="displayName"
                type="text"
                maxlength="120"
                placeholder="Jane Doe"
                @input="onNameInput"
              >
            </div>
            <div>
              <label for="testimonial-role">Role or company (optional)</label>
              <input
                id="testimonial-role"
                v-model="roleOrCompany"
                type="text"
                maxlength="160"
                placeholder="Founder, Acme Labs"
              >
            </div>
          </div>

          <label class="checkbox-row">
            <input v-model="allowPublicUse" type="checkbox">
            <span>Sulla may feature this testimonial publicly with my name/role above</span>
          </label>

          <div v-if="formError" class="inline-error">{{ formError }}</div>

          <div class="actions">
            <small>10–4,000 characters. You can update permission preferences anytime via support.</small>
            <a class="button" href="#home">Cancel</a>
            <button type="button" class="primary" :disabled="!canSubmit" @click="submitTestimonial">
              {{ submitting ? 'Submitting…' : 'Submit testimonial' }}
            </button>
          </div>
        </div>
      </div>

      <div class="card history-card">
        <div class="cardhead">
          <h2>Your submitted testimonials</h2>
          <button type="button" class="compact-btn" :disabled="loadingList" @click="loadTestimonials">
            {{ loadingList ? 'Refreshing…' : 'Refresh' }}
          </button>
        </div>
        <div class="cardbody">
          <div v-if="listError" class="inline-error">{{ listError }}</div>
          <div v-else-if="loadingList && !testimonials.length" class="empty">Loading your testimonials…</div>
          <div v-else-if="!testimonials.length" class="empty">You haven't submitted a testimonial yet.</div>
          <div v-else class="history-list">
            <article v-for="item in testimonials" :key="item.id || item.createdAt + item.quote.slice(0, 16)" class="history-item">
              <div class="history-top">
                <span v-if="item.rating" class="stars-display small">{{ starsLabel(item.rating) }}</span>
                <span class="pill">{{ item.status || 'pending' }}</span>
                <span class="pill muted">{{ item.allowPublicUse ? 'Public' : 'Private' }}</span>
                <small class="push">{{ prettyDate(item.createdAt) }}</small>
              </div>
              <p class="history-quote">{{ item.quote }}</p>
              <small v-if="item.displayName || item.roleOrCompany" class="history-attribution">
                {{ [item.displayName, item.roleOrCompany].filter(Boolean).join(' · ') }}
              </small>
            </article>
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
.cardhead > .pill, .cardhead > .compact-btn { margin-left: auto; }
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
.field-header { display: flex; align-items: baseline; justify-content: space-between; margin: 14px 0 6px; }
.field-header label { margin: 0; }
label { display: block; font-weight: 600; margin: 14px 0 6px; }
.form-card .cardbody > label:first-child { margin-top: 0; }
.star-picker { display: flex; align-items: center; gap: 6px; }
.star-btn {
  width: 34px;
  height: 34px;
  padding: 0;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);
  background: var(--bg-surface);
  color: var(--text-muted);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
.star-btn.active {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.star-caption { margin-left: 6px; font-size: 12px; color: var(--text-secondary); }
.link-btn {
  border: 0;
  background: transparent;
  color: var(--accent);
  padding: 2px 6px;
  font-size: 12px;
  cursor: pointer;
}
textarea, input[type="text"] {
  width: 100%;
  border: 1px solid color-mix(in srgb, var(--text-primary) 14%, transparent);
  border-radius: 9px;
  background: var(--bg-surface);
  color: var(--text-primary);
  padding: 9px 11px;
  font: inherit;
  outline: 0;
}
textarea:focus, input[type="text"]:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 11%, transparent);
}
textarea { min-height: 120px; resize: vertical; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.checkbox-row {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-top: 14px;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
}
.checkbox-row input[type="checkbox"] {
  width: 16px;
  height: 16px;
  margin: 0;
  flex: none;
  accent-color: var(--accent);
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
.inline-error {
  margin-top: 12px;
  padding: 10px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--status-error) 35%, transparent);
  background: color-mix(in srgb, var(--status-error) 10%, transparent);
  color: var(--status-error);
  font-size: 12.5px;
}
.inline-info {
  margin-top: 12px;
  padding: 9px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--text-secondary);
  font-size: 12.5px;
}
.badge-ok {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--status-success) 15%, transparent);
  color: var(--status-success);
}
.pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--accent) 11%, transparent);
  color: var(--accent);
}
.pill.muted {
  background: color-mix(in srgb, var(--text-primary) 7%, transparent);
  color: var(--text-secondary);
}
.stars-display { color: var(--accent); font-size: 16px; letter-spacing: 2px; margin-bottom: 8px; }
.stars-display.small { font-size: 13px; letter-spacing: 1px; margin-bottom: 0; }
.submitted-quote {
  margin: 0 0 10px;
  padding: 12px 14px;
  border-left: 3px solid var(--accent);
  border-radius: 0 8px 8px 0;
  background: var(--bg-surface-alt);
  white-space: pre-wrap;
}
.meta-line { font-size: 12.5px; color: var(--text-secondary); }
.history-list { display: grid; gap: 10px; }
.history-item {
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 9%, transparent);
  border-radius: 10px;
  background: var(--bg-elevated);
}
.history-top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.push { margin-left: auto; }
.history-quote { margin: 0 0 6px; white-space: pre-wrap; color: var(--text-primary); }
.history-attribution { display: block; color: var(--text-muted); }
.empty { padding: 20px 8px; text-align: center; color: var(--text-muted); }
@media (max-width: 680px) {
  .two-col { grid-template-columns: 1fr; }
  .callout { flex-direction: column; }
}
</style>
