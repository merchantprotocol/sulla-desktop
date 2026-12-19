<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    class="marketplace"
    :class="{ 'is-detail': showingDetail }"
  >
    <!-- Auth check still in flight — brief placeholder so the panel
         doesn't flicker into view before we know the user's state. -->
    <div
      v-if="signedIn === null"
      class="full-loading"
    >
      Checking Sulla Cloud session…
    </div>

    <!-- Not signed in — reuse the exact Sulla Cloud card from My Profile
         so the two surfaces show the same state + flows. -->
    <div
      v-else-if="!signedIn"
      class="signin-gate"
    >
      <SullaCloudCard
        rationale="You need a Sulla Cloud account to install workflows, agents, skills, functions, integrations, recipes, and files from the marketplace — and to publish your own."
        @signed-in="onSignedIn"
        @signed-out="onSignedOut"
      />
    </div>

    <!-- Full-page detail takes over when open; list is hidden. -->
    <MarketplaceDetail
      v-else-if="mp.detail.value"
      :row="mp.detail.value.row"
      :manifest="mp.detail.value.manifest"
      :installing="mp.installing.value === mp.detail.value.row.id"
      :install-error="mp.installError.value"
      :installed-info="installedForOpenDrawer"
      :update-available="detailUpdateAvailable"
      :buying="buyingId === mp.detail.value.row.id"
      @close="onCloseDetail"
      @install="onInstall(mp.detail.value.row.id)"
      @install-all="onInstall(mp.detail.value.row.id, true)"
      @buy="onBuy(mp.detail.value.row.id)"
      @open-dependency="onOpenDependency"
      @filter="onListingFilter"
    />
    <div
      v-else-if="mp.detailLoading.value"
      class="full-loading"
    >
      Loading template details…
    </div>

    <template v-else>
      <!-- Left filter rail -->
      <aside class="rail">
        <div class="rail-head">
          Marketplace
        </div>

        <!-- Top-level view switch. "Browse" keeps the current
           community-feed experience; "My Submissions" swaps the content
           column for the signed-in user's own publishes, with status and
           takedown controls. Kind + Sort only apply to Browse, so those
           sections collapse when Submissions is active. -->
        <div class="rail-section">
          <div class="rail-label">
            View
          </div>
          <nav class="rail-nav">
            <button
              type="button"
              class="rail-item plain"
              :class="{ on: view === 'browse' }"
              @click="setView('browse')"
            >
              <span class="label">Browse</span>
            </button>
            <button
              type="button"
              class="rail-item plain"
              :class="{ on: view === 'submissions' }"
              @click="setView('submissions')"
            >
              <span class="label">My Submissions</span>
              <span
                v-if="view === 'submissions' && submissionsTotal > 0"
                class="rail-count"
              >{{ submissionsTotal }}</span>
            </button>
          </nav>
        </div>

        <template v-if="view === 'browse'">
          <div class="rail-section">
            <div class="rail-label">
              Kind
            </div>
            <nav class="rail-nav">
              <button
                v-for="k in KIND_OPTIONS"
                :key="k.value"
                type="button"
                class="rail-item"
                :class="[
                  { on: mp.kind.value === k.value },
                  `kind-${k.value}`,
                ]"
                :style="k.value === 'all' ? undefined : { '--kind-color': k.color }"
                @click="onKind(k.value)"
              >
                <span class="dot" />
                <span class="label">{{ k.label }}</span>
              </button>
            </nav>
          </div>

          <div class="rail-section">
            <div class="rail-label">
              Sort
            </div>
            <nav class="rail-nav">
              <button
                v-for="s in SORT_OPTIONS"
                :key="s.value"
                type="button"
                class="rail-item plain"
                :class="{ on: mp.sort.value === s.value }"
                @click="onSort(s.value)"
              >
                <span class="label">{{ s.label }}</span>
              </button>
            </nav>
          </div>
        </template>

        <div class="rail-footer">
          <p v-if="view === 'browse'">
            Signed-in browse — installs land in your Library.
          </p>
          <p v-else>
            Every workflow, agent, skill, function, integration, recipe, and files bundle you've submitted.
            Status updates arrive from the reviewers.
          </p>
        </div>
      </aside>

      <!-- Main content — Browse -->
      <section
        v-if="view === 'browse'"
        class="content"
      >
        <div class="content-head">
          <h3>{{ searchMode ? `Results${searchDraft.trim() ? ` for “${searchDraft.trim()}”` : ''}` : headingLabel }}</h3>
          <div class="search-wrap">
            <MarketplaceSearchBar
              :query="searchDraft"
              :filters-open="filtersOpen"
              @update:query="searchDraft = $event"
              @toggle-filters="filtersOpen = !filtersOpen"
              @submit="submitSearch"
            />
            <MarketplaceFiltersPopover
              :open="filtersOpen"
              :facets="searchFacets"
              :state="searchState"
              :result-count="filteredListings.length"
              @update:state="setSearchState"
              @apply="applySearchFilters"
              @close="filtersOpen = false"
            />
          </div>
        </div>

        <MarketplaceResultsView
          v-if="searchMode"
          :rows="filteredListings"
          :facets="searchFacets"
          :state="searchState"
          :loading="mp.isLoading.value"
          :install-state="mp.installStateFor"
          :installing-id="mp.installing.value"
          @update:state="applyState"
          @open-detail="onOpen($event.id)"
          @filter="onListingFilter"
          @install="onInstall($event.id)"
          @buy="onBuy($event.id)"
          @close="clearSearch"
        />

        <div
          v-else-if="mp.error.value"
          class="banner err"
        >
          <strong>Marketplace unavailable</strong>
          <p>{{ mp.error.value }}</p>
          <button
            type="button"
            class="btn ghost"
            @click="mp.load"
          >
            Retry
          </button>
        </div>

        <div
          v-else-if="mp.isLoading.value && mp.templates.value.length === 0"
          class="status"
        >
          Loading the marketplace…
        </div>

        <div
          v-else-if="mp.isEmpty.value"
          class="status"
        >
          Nothing here yet. Try clearing the filter or checking back once the community starts publishing.
        </div>

        <template v-else>
          <div class="marketplace-grid">
            <MarketplaceStrip
              v-for="t in filteredListings"
              :key="t.id"
              :row="t"
              :installing="mp.installing.value === t.id"
              :install-state="mp.installStateFor(t)"
              @open="onOpen(t.id)"
              @install="onInstall(t.id)"
              @buy="onBuy(t.id)"
            />
          </div>

          <div
            v-if="mp.totalPages.value > 1"
            class="pagination"
          >
            <button
              type="button"
              class="btn ghost"
              :disabled="mp.page.value <= 1"
              @click="mp.setPage(mp.page.value - 1)"
            >
              ← Prev
            </button>
            <span class="page-label">Page {{ mp.page.value }} of {{ mp.totalPages.value }}</span>
            <button
              type="button"
              class="btn ghost"
              :disabled="mp.page.value >= mp.totalPages.value"
              @click="mp.setPage(mp.page.value + 1)"
            >
              Next →
            </button>
          </div>
        </template>
      </section>

      <!-- Main content — My Submissions -->
      <section
        v-else
        class="content"
      >
        <div class="content-head">
          <h3>My Submissions</h3>
          <button
            type="button"
            class="btn ghost"
            :disabled="submissionsLoading"
            @click="loadSubmissions"
          >
            {{ submissionsLoading ? 'Refreshing…' : 'Refresh' }}
          </button>
        </div>

        <div
          v-if="submissionsError"
          class="banner err"
        >
          <strong>{{ submissionsErrorTitle }}</strong>
          <p>{{ submissionsError }}</p>
          <button
            type="button"
            class="btn ghost"
            @click="loadSubmissions"
          >
            Retry
          </button>
        </div>

        <div
          v-else-if="submissionsLoading && submissions.length === 0"
          class="status"
        >
          Loading your submissions…
        </div>

        <div
          v-else-if="submissions.length === 0"
          class="status"
        >
          You haven't published anything yet. Publish a workflow from the
          canvas and it'll show up here with its review status.
        </div>

        <template v-else>
          <article
            v-for="s in submissions"
            :key="s.id"
            class="submission-row"
          >
            <div class="sub-main">
              <div class="sub-title">
                <span
                  class="kind-pill"
                  :class="`kind-${s.kind}`"
                  :style="{ '--kind-color': marketplaceKindInfo(s.kind)?.color }"
                >{{ kindLabel(s.kind) }}</span>
                <span
                  v-if="isFilesAppSubmission(s)"
                  class="files-app-pill"
                >Files App</span>
                <span class="sub-name">{{ s.name }}</span>
                <span class="sub-version">v{{ s.version }}</span>
              </div>
              <div
                v-if="s.description"
                class="sub-desc"
              >
                {{ s.description }}
              </div>
              <div class="sub-meta">
                <span
                  class="status-pill"
                  :class="`status-${s.status}`"
                >
                  <span class="dot" />
                  {{ STATUS_LABELS[s.status] }}
                </span>
                <span
                  class="status-pill bundle"
                  :class="`bundle-${s.bundle_status}`"
                >Bundle: {{ s.bundle_status }}</span>
                <span
                  v-if="typeof s.download_count === 'number' && s.status === 'approved'"
                  class="meta-item"
                >⬇ {{ s.download_count }}</span>
                <span class="meta-item subtle">Submitted {{ formatRelative(s.created_at) }}</span>
                <span
                  v-if="s.reviewed_at"
                  class="meta-item subtle"
                >Reviewed {{ formatRelative(s.reviewed_at) }}</span>
              </div>
              <div
                v-if="s.admin_notes"
                class="sub-notes"
              >
                <strong>Reviewer notes:</strong> {{ s.admin_notes }}
              </div>
            </div>
            <div class="sub-actions">
              <button
                type="button"
                class="btn ghost"
                @click="onOpen(s.id)"
              >
                View
              </button>
              <button
                type="button"
                class="btn danger"
                :disabled="takingDownId === s.id"
                @click="confirmTakedown(s)"
              >
                {{ takingDownId === s.id ? 'Removing…' : (s.status === 'approved' ? 'Take down' : 'Delete') }}
              </button>
            </div>
          </article>

          <div
            v-if="submissionsTotalPages > 1"
            class="pagination"
          >
            <button
              type="button"
              class="btn ghost"
              :disabled="submissionsPage <= 1 || submissionsLoading"
              @click="setSubmissionsPage(submissionsPage - 1)"
            >
              ← Prev
            </button>
            <span class="page-label">Page {{ submissionsPage }} of {{ submissionsTotalPages }}</span>
            <button
              type="button"
              class="btn ghost"
              :disabled="submissionsPage >= submissionsTotalPages || submissionsLoading"
              @click="setSubmissionsPage(submissionsPage + 1)"
            >
              Next →
            </button>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import SullaCloudCard from '@pkg/components/account/SullaCloudCard.vue';
import MarketplaceDetail from '@pkg/components/routines/MarketplaceDetail.vue';
import MarketplaceFiltersPopover from '@pkg/components/routines/MarketplaceFiltersPopover.vue';
import MarketplaceResultsView from '@pkg/components/routines/MarketplaceResultsView.vue';
import MarketplaceSearchBar from '@pkg/components/routines/MarketplaceSearchBar.vue';
import { MarketplaceSearchController } from '@pkg/components/routines/MarketplaceSearchController';
import MarketplaceStrip from '@pkg/components/routines/MarketplaceStrip.vue';
import { MarketplaceListingPresenter } from '@pkg/composables/MarketplaceListingPresenter';
import { MarketplaceListingRepository } from '@pkg/composables/MarketplaceListingRepository';
import { MarketplaceSearchService, type MarketplaceSearchState, type MarketplaceFacet } from '@pkg/composables/MarketplaceSearchService';
import { MARKETPLACE_KIND_OPTIONS, marketplaceKindInfo, marketplaceKindLabel, type MarketplaceKind } from '@pkg/composables/marketplaceKinds';
import type { FilesSummary } from '@pkg/main/marketplace/filesBundleTypes';
import type { KindFilter, MarketplaceSort } from '@pkg/composables/useMarketplace';
import { useMarketplace } from '@pkg/composables/useMarketplace';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

type SortValue = MarketplaceSort;

const KIND_OPTIONS = MARKETPLACE_KIND_OPTIONS;
const router = useRouter();
const kindLabel = (kind: string) => marketplaceKindLabel(kind);

const SORT_OPTIONS: { value: SortValue; label: string }[] = [
  { value: 'popular', label: 'Popular' },
  { value: 'newest', label: 'Newest' },
  { value: 'featured', label: 'Featured' },
];

// User-visible strings for the review statuses the server emits. Keep
// the internal values untouched ("rejected" is what the DB uses, even
// though the UI reads it as "Not accepted" in most cases).
const STATUS_LABELS: Record<'pending' | 'approved' | 'rejected', string> = {
  pending:  'Pending review',
  approved: 'Approved',
  rejected: 'Rejected',
};

interface SubmissionRow {
  id:              string;
  kind:            MarketplaceKind;
  slug:            string;
  name:            string;
  description?:    string | null;
  version:         string;
  status:          'pending' | 'approved' | 'rejected';
  bundle_status:   'pending' | 'uploaded' | 'missing';
  download_count?: number;
  admin_notes?:    string | null;
  reviewed_at?:    string | null;
  created_at:      string;
  updated_at:      string;
  filesSummary?:   FilesSummary | null;
  files?:          FilesSummary | null;
  hasAppManifest?: boolean;
  isFilesApp?:     boolean;
}

const isFilesAppSubmission = (row: SubmissionRow) => MarketplaceListingPresenter.isFilesApp(row as unknown as Record<string, unknown>);

const mp = useMarketplace();
const listingRepository = new MarketplaceListingRepository({
  browse: options => ipcRenderer.invoke('marketplace-browse', { ...options, sort: 'popular' }),
  detail: id => ipcRenderer.invoke('marketplace-detail', id),
});
const catalogRows = ref(mp.templates.value);
const catalogKinds = ref<Map<string, string[]>>(new Map());

// Auth gate — the marketplace is Cloud-backed, so without a Sulla Cloud
// session the browse + submissions endpoints return "Sign in" errors.
// The SullaCloudCard component is the source of truth: it fetches
// status on mount and emits 'signed-in' / 'signed-out'. The parent's
// own check is a best-effort first guess so we skip rendering the card
// when we're already sure the user is signed in, avoiding a flash.
const signedIn = ref<boolean | null>(null); // null = still checking
async function refreshAuthStatus(): Promise<boolean> {
  try {
    const status = await ipcRenderer.invoke('sulla-cloud:get-status');
    signedIn.value = !!status?.signedIn;
  } catch (err) {
    // Don't assume signed-out on failure — the card will query again
    // on mount and emit the real state. Leaving this null shows the
    // card while it resolves the truth.
    console.error('[MarketplaceTab] get-status failed:', err);
    signedIn.value = null;
  }
  return !!signedIn.value;
}
async function onSignedIn() {
  signedIn.value = true;
  await mp.load();
}
function onSignedOut() {
  signedIn.value = false;
}
const searchDraft = ref('');
const filtersOpen = ref(false);
const emptyFacets = () => ({ topics: [] as string[], kinds: [] as string[], media: [] as string[], price: [] as string[], length: [] as string[], apps: [] as string[], approval: [] as string[] });
const selectedFacets = ref<Record<string, string[]>>(emptyFacets());
const searchState = computed<MarketplaceSearchState>(() => ({ q: searchDraft.value, ...selectedFacets.value, sort: 'relevance' }));
const searchService = computed(() => new MarketplaceSearchService(catalogRows.value, catalogKinds.value));

const filteredListings = computed(() => searchService.value.search(searchState.value));
const searchMode = ref(false);
const searchController = new MarketplaceSearchController(router, () => searchService.value);
const searchFacets = computed<MarketplaceFacet[]>(() => searchService.value.facets(searchState.value));
async function applyState(state: MarketplaceSearchState) { searchDraft.value = state.q; selectedFacets.value = { topics: state.topics, kinds: state.kinds, media: state.media, price: state.price, length: state.length, apps: state.apps, approval: state.approval }; await searchController.apply(state); searchMode.value = true }
function setSearchState(state: MarketplaceSearchState) { searchDraft.value = state.q; selectedFacets.value = { topics: state.topics, kinds: state.kinds, media: state.media, price: state.price, length: state.length, apps: state.apps, approval: state.approval } }
async function clearSearch() { await searchController.clear(); searchDraft.value = ''; selectedFacets.value = emptyFacets(); searchMode.value = false }

function applySearchFilters(): void {
  filtersOpen.value = false;
  applyState(searchState.value).catch(() => undefined);
}

// ── My Submissions state ──
const view = ref<'browse' | 'submissions'>('browse');
const submissions = ref<SubmissionRow[]>([]);
const submissionsTotal = ref(0);
const submissionsPage = ref(1);
const SUBMISSIONS_LIMIT = 25;
const submissionsLoading = ref(false);
const submissionsError = ref<string | null>(null);
// Banner copy differs depending on which call failed — the error body is
// the same slot, but "Couldn't load your submissions" is wrong when the
// failure came from a takedown (row list loaded fine).
const submissionsErrorTitle = ref('Couldn\'t load your submissions');
const takingDownId = ref<string | null>(null);

const submissionsTotalPages = computed(() => {
  if (submissionsTotal.value === 0) return 1;
  return Math.max(1, Math.ceil(submissionsTotal.value / SUBMISSIONS_LIMIT));
});
const buyingId = ref<string | null>(null);

const emit = defineEmits<(e: 'installed', info: { kind: string; slug: string; path: string; name: string }) => void>();

const showingDetail = computed(() => !!mp.detail.value || mp.detailLoading.value);

const headingLabel = computed(() => {
  const kind = KIND_OPTIONS.find(k => k.value === mp.kind.value);

  return kind?.value === 'all' ? 'All kinds' : kind?.label ?? 'Marketplace';
});

const installedForOpenDrawer = computed(() => {
  const row = mp.detail.value?.row;
  if (!row) return null;
  const entry = mp.installedEntryFor(row);
  if (entry) return { kind: entry.kind, slug: entry.slug, path: entry.path, name: row.name, version: entry.version };

  return mp.lastInstalled.value;
});

const detailUpdateAvailable = computed(() => {
  const row = mp.detail.value?.row;

  return !!row && mp.installStateFor(row) === 'update';
});

// Deep-link receiver: AgentRouter dispatches this CustomEvent after
// the sulla://marketplace/install?id=<id> handler focuses (or creates)
// the marketplace tab. We load the detail view for the requested
// template so the user lands on the correct page without an extra
// click. The 100ms retry window covers the case where this component
// hasn't finished mounting when the event fires on a brand-new tab.
function onOpenDetailEvent(ev: Event) {
  const id = (ev as CustomEvent<{ id?: string }>).detail?.id;
  if (!id) return;
  mp.clearInstallResult();
  mp.loadDetail(id).catch(() => undefined);
}

onMounted(async() => {
  searchController.syncFromRoute().then(state => { searchDraft.value = state.q; selectedFacets.value = { topics: state.topics, kinds: state.kinds, media: state.media, price: state.price, length: state.length, apps: state.apps, approval: state.approval }; searchMode.value = searchController.isResultsMode; if (searchController.listingId) mp.loadDetail(searchController.listingId).catch(() => undefined); }).catch(() => undefined);
  window.addEventListener('sulla:marketplace-open-detail', onOpenDetailEvent);
  // Returning from the hosted checkout only triggers a server-authoritative
  // ownership refresh; success/cancel query parameters are never consulted.
  window.addEventListener('focus', onMarketplaceFocus);
  const authed = await refreshAuthStatus();
  if (authed) {
    mp.load().catch(() => undefined);
    listingRepository.loadCatalog().then(async rows => {
      catalogRows.value = rows;
      catalogKinds.value = await listingRepository.loadKinds(rows);
    }).catch(() => undefined);
  }
});

watch(() => router.currentRoute.value.query.listing, listing => {
  searchController.syncFromRoute().then(state => {
    searchDraft.value = state.q;
    selectedFacets.value = { topics: state.topics, kinds: state.kinds, media: state.media, price: state.price, length: state.length, apps: state.apps, approval: state.approval };
    searchMode.value = searchController.isResultsMode;
    if (typeof listing === 'string' && listing) mp.loadDetail(listing).catch(() => undefined);
    else mp.clearDetail();
  }).catch(() => undefined);
});

onUnmounted(() => {
  window.removeEventListener('sulla:marketplace-open-detail', onOpenDetailEvent);
  window.removeEventListener('focus', onMarketplaceFocus);
});

async function onMarketplaceFocus() {
  await mp.load().catch(() => undefined);
  const ownedIds = await mp.refreshOwnership().catch(() => null);
  if (ownedIds) catalogRows.value = catalogRows.value.map(row => row.is_paid ? { ...row, owned: ownedIds.has(row.id) } : row);
  const id = mp.detail.value?.row.id;
  if (id) await mp.loadDetail(id).catch(() => undefined);
}

function onKind(k: KindFilter) {
  mp.setKind(k).catch(() => undefined);
}
function onSort(s: SortValue) {
  mp.setSort(s).catch(() => undefined);
}
function submitSearch() { applyState(searchState.value).catch(() => undefined) }
// The route `listing` watcher is the only detail loader; opening just sets the route.
function onOpen(id: string) {
  mp.clearInstallResult();
  searchController.openListing(id).catch(() => undefined);
}
function onCloseDetail() {
  mp.clearDetail();
  mp.clearInstallResult();
  searchController.closeListing().catch(() => undefined);
}

function onListingFilter(key: 'topic' | 'type', value: string) {
  const state: MarketplaceSearchState = { q: '', topics: key === 'topic' ? [value] : [], kinds: key === 'type' ? [value] : [], media: [], price: [], length: [], apps: [], approval: [], sort: 'relevance' };
  onCloseDetail();
  applyState(state).catch(() => undefined);
}

async function onInstall(id: string, includeDependencies = false) {
  const row = mp.templates.value.find(t => t.id === id) ?? mp.detail.value?.row;
  const isUpdate = !!row && mp.installStateFor(row) === 'update';
  const replaces = isUpdate && row ? mp.installedEntryFor(row)?.templateId : undefined;
  const install = (overwrite: boolean) => includeDependencies
    ? mp.installAll(id, { overwrite, replaces })
    : mp.install(id, { overwrite, replaces });
  let result = await install(false);
  if (result?.localEditKept) {
    const details = result.warnings?.[0];
    if (result.overwriteBlocked) {
      window.alert(details || `The Marketplace version was not applied to ${ result.name }; the current database edit cannot be preserved in Files history yet.`);
      return;
    }
    const message = result.confirmationMessage ?? `You edited ${ result.name } locally. Replace your edit with the Marketplace version? Your edit stays in Files history.`;
    const confirmation = result.confirmationMessage ? message : details ? `${ message }\n\n${ details }` : message;
    if (!window.confirm(confirmation)) return;
    result = await install(true);
  }
  if (result) {
    if (result.localEditKept) {
      window.alert(result.warnings?.[0] || `Local edit kept for ${ result.name }; the Marketplace version was not applied.`);

      return;
    }
    if (result.alreadyInstalled) {
      window.alert(`${ result.name } is already installed → ${ result.path }`);

      return;
    }
    emit('installed', result);
    const warning = result.warnings?.length ? `\n\nWarning: ${ result.warnings.join('\nWarning: ') }` : '';
    window.alert((result.updated
      ? `Updated ${ result.name } to v${ result.version } → ${ result.path }`
      : `Installed ${ result.name } (${ marketplaceKindLabel(result.kind) }) → ${ result.path }`) + warning);

    return;
  }
  const err = mp.installError.value;
  window.alert(`Install failed${ err ? `: ${ err }` : '.' }`);
}

async function onBuy(id: string) {
  buyingId.value = id;
  try {
    const error = await mp.checkout(id);
    if (error) window.alert(`Checkout couldn't be opened: ${error}`);
  } finally {
    buyingId.value = null;
  }
}

async function onOpenDependency(dependency: { kind: MarketplaceKind; slug: string }) {
  await mp.loadRelated(dependency.kind, dependency.slug);
  if (mp.detailError.value) window.alert(mp.detailError.value);
}

// ── My Submissions ──
// Lazy-loaded the first time the user switches to the Submissions view,
// and again on every explicit refresh / page change. Kept local to this
// component for now — if "My Submissions" grows a detail view or gets
// shared with another page, lift into a composable.
async function loadSubmissions() {
  submissionsLoading.value = true;
  submissionsError.value = null;
  submissionsErrorTitle.value = 'Couldn\'t load your submissions';
  try {
    const res = await ipcRenderer.invoke('marketplace-my-submissions', {
      page:  submissionsPage.value,
      limit: SUBMISSIONS_LIMIT,
    }) as { templates: SubmissionRow[]; total: number; page: number; limit: number } | { error: string };

    if ('error' in res) {
      submissionsError.value = res.error;
      submissions.value = [];
      submissionsTotal.value = 0;
      return;
    }

    submissions.value = res.templates ?? [];
    submissionsTotal.value = res.total ?? 0;
  } catch (err) {
    submissionsError.value = err instanceof Error ? err.message : String(err);
    submissions.value = [];
    submissionsTotal.value = 0;
  } finally {
    submissionsLoading.value = false;
  }
}

function setView(next: 'browse' | 'submissions') {
  if (view.value === next) return;
  view.value = next;
  if (next === 'submissions') {
    // Load on entry — the list is scoped to the caller and small (the
    // marketplace won't surface thousands of personal submissions), so
    // refetching each time keeps status freshness without needing
    // server-side push.
    loadSubmissions().catch(() => undefined);
  }
}

function setSubmissionsPage(nextPage: number) {
  if (nextPage < 1 || nextPage > submissionsTotalPages.value) return;
  submissionsPage.value = nextPage;
  loadSubmissions().catch(() => undefined);
}

async function confirmTakedown(s: SubmissionRow) {
  // Hard-delete vs soft-withdraw depends on status — server decides,
  // we just surface that decision in the confirm copy so the user
  // isn't surprised afterwards.
  const isApproved = s.status === 'approved';
  const ok = window.confirm(
    isApproved
      ? `Take "${ s.name }" v${ s.version } off the marketplace?\n\nThe bundle will be removed and the listing won't be downloadable. The row stays in your history so you can see what you've withdrawn.`
      : `Delete "${ s.name }" v${ s.version } submission?\n\nIt's still in review — this will remove it completely.`,
  );
  if (!ok) return;

  takingDownId.value = s.id;
  try {
    const res = await ipcRenderer.invoke('marketplace-takedown', s.id) as
      | { success: true; action: 'deleted' | 'withdrawn' }
      | { error: string };

    if ('error' in res) {
      submissionsErrorTitle.value = 'Couldn\'t take down that submission';
      submissionsError.value = res.error;
      return;
    }

    // Refresh from the server so the row's new state (withdrawn → shows
    // as rejected) is authoritative. If this was the last row on the
    // page, stepping back prevents showing an empty page.
    if (submissions.value.length === 1 && submissionsPage.value > 1) {
      submissionsPage.value -= 1;
    }
    await loadSubmissions();
  } catch (err) {
    submissionsErrorTitle.value = 'Couldn\'t take down that submission';
    submissionsError.value = err instanceof Error ? err.message : String(err);
  } finally {
    takingDownId.value = null;
  }
}

/**
 * Short relative timestamp for the meta row. Formatted here (not in the
 * template) so we can return a graceful "—" for malformed inputs instead
 * of rendering "Invalid Date". Not i18n-aware — matches the rest of the
 * marketplace UI for now.
 */
function formatRelative(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const diff = Date.now() - t;
  if (diff < 60_000) return 'just now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${ mins }m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${ hrs }h ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${ days }d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${ months }mo ago`;
  const years = Math.round(days / 365);
  return `${ years }y ago`;
}
</script>

<style scoped lang="scss">
.marketplace {
  display: grid;
  grid-template-columns: 220px 1fr;
  gap: 24px;
  margin-top: 8px;
  min-height: 400px;
}
// When the full-page detail is open, drop the grid and let the detail
// page own the whole tab width. Without this the detail sits inside the
// 1fr track with 220px of dead space to its left where the rail used to
// be — which is exactly the "all jacked up" layout.
.marketplace.is-detail {
  display: block;
  grid-template-columns: none;
}

.rail {
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg-surface);
  padding: 16px 12px;
  position: sticky;
  top: 16px;
  align-self: start;
}
.rail-head {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.25em;
  text-transform: uppercase;
  color: var(--steel-400);
  margin-bottom: 16px;
  padding: 0 8px;
}
.rail-section + .rail-section { margin-top: 14px; }
.rail-label {
  font-family: var(--font-mono);
  font-size: 8px;
  letter-spacing: 0.25em;
  text-transform: uppercase;
  color: var(--steel-400);
  padding: 0 8px 6px;
  border-bottom: 1px dashed var(--border-default);
  margin-bottom: 6px;
}
.rail-nav { display: flex; flex-direction: column; gap: 2px; }
.rail-item {
  display: grid;
  grid-template-columns: 8px 1fr;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--steel-200);
  font-family: var(--font-body);
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
  text-align: left;
}
.rail-item.plain {
  grid-template-columns: 1fr;
}
.rail-item:hover {
  background: var(--bg-surface);
  color: var(--text-primary);
}
.rail-item.on {
  background: var(--bg-surface);
  border-color: var(--border-default);
  color: var(--text-primary);
}

.dot {
  width: 8px; height: 8px;
  border-radius: 50%;
  background: var(--bg-surface);
}
.rail-item[class*="kind-"] .dot { background: var(--kind-color); }
.rail-item.kind-all      .dot { background: linear-gradient(135deg, #4a6fa5, #c026d3); }

.rail-footer {
  margin-top: 18px;
  padding: 10px 8px 0;
  border-top: 1px dashed var(--border-default);
}
.rail-footer p {
  font-family: var(--font-body);
  font-size: 11px;
  color: var(--steel-400);
  line-height: 1.5;
  margin: 0;
}

.content { min-width: 0; }
.content-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
  flex-wrap: wrap;
}
.content-head h3 {
  font-family: var(--font-display);
  font-style: italic;
  font-size: 22px;
  color: var(--text-primary);
  margin: 0;
}

.search-box {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  background: var(--bg-surface-alt);
  border: 0;
  border-radius: 4px;
  min-width: 280px;
  flex: 1;
  max-width: 480px;
}
.search-box svg { width: 14px; height: 14px; color: var(--steel-400); }
.search-box input {
  flex: 1;
  background: transparent;
  border: 0;
  box-shadow: none;
  -webkit-appearance: none;
  appearance: none;
  color: var(--text-primary);
  font-family: var(--font-body);
  font-size: 12.5px;
  outline: 0;
}
.search-box input::-webkit-search-decoration,
.search-box input::-webkit-search-cancel-button {
  -webkit-appearance: none;
}
.search-box .count {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.15em;
  text-transform: uppercase;
  color: var(--steel-400);
}

.status {
  text-align: center;
  padding: 40px 20px;
  font-family: var(--font-body);
  color: var(--steel-300);
  font-size: 13px;
}
.banner {
  padding: 16px 18px;
  border-radius: 4px;
  font-family: var(--font-body);
  font-size: 13px;
}
.banner.err {
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-primary);
}
.banner strong { display: block; margin-bottom: 4px; color: var(--accent); }
.banner p { margin: 0 0 10px; }

.pagination {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 16px;
  padding: 16px 0;
}
.page-label {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: var(--steel-300);
}
.btn {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: 8px 14px;
  border-radius: 4px;
  border: 1px solid transparent;
  cursor: pointer;
  background: transparent;
  color: var(--steel-200);
}
.btn.ghost {
  border-color: var(--border-default);
}
.btn.ghost:hover:not(:disabled) { border-color: var(--steel-300); color: var(--accent); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }

.full-loading {
  /* Parent grid is `220px 1fr`; without spanning, the placeholder lands
     in the rail column and shows up as a sliver. */
  grid-column: 1 / -1;
  padding: 80px 20px;
  text-align: center;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: var(--steel-300);
}

.signin-gate {
  /* Span the whole marketplace grid + center the Sulla Cloud card. The
     card is a bounded box, so we just pad + cap width around it. */
  grid-column: 1 / -1;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding: 48px 32px;
  overflow-y: auto;
}

.signin-gate > :deep(.account-card) {
  width: 100%;
  max-width: 480px;
}

// ── My Submissions list ──
.rail-count {
  justify-self: end;
  margin-left: auto;
  padding: 0 6px;
  min-width: 18px;
  text-align: center;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--steel-200);
}

.btn.danger {
  background: var(--bg-surface);
  border-color: var(--border-default);
  color: var(--text-primary);
}
.btn.danger:hover:not(:disabled) {
  background: var(--bg-surface);
  border-color: var(--border-default);
  color: var(--text-primary);
}

.submission-row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 14px;
  align-items: center;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg-surface);
  margin-bottom: 8px;
}
.submission-row + .submission-row { margin-top: 0; }

.sub-main { min-width: 0; }

.sub-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}
.sub-name {
  font-family: var(--font-body);
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-primary);
}
.sub-version {
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--steel-400);
  letter-spacing: 0.06em;
}

.kind-pill {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.2em;
  text-transform: uppercase;
  padding: 2px 8px;
  border-radius: 3px;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--kind-color, var(--bg-surface)) 58%, transparent);
}
.files-app-pill {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, #3ea89f 45%, transparent);
  color: #3ea89f;
  background: color-mix(in srgb, #3ea89f 14%, transparent);
}

.sub-desc {
  margin-top: 6px;
  font-family: var(--font-body);
  font-size: 12.5px;
  color: var(--steel-200);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.sub-meta {
  margin-top: 10px;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--steel-300);
}
.sub-meta .meta-item.subtle { color: var(--steel-400); }

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid transparent;
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.status-pill .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
.status-pill.status-pending  { background: var(--accent); border-color: var(--accent); color: var(--accent); }
.status-pill.status-pending  .dot { background: var(--accent); }
.status-pill.status-approved { background: var(--accent); border-color: var(--accent); color: var(--accent); }
.status-pill.status-approved .dot { background: var(--accent); }
.status-pill.status-rejected { background: var(--accent); border-color: var(--accent); color: var(--accent); }
.status-pill.status-rejected .dot { background: var(--accent); }
.status-pill.bundle {
  background: var(--bg-surface);
  border-color: var(--border-default);
  color: var(--steel-300);
}

.sub-notes {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 4px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  font-family: var(--font-body);
  font-size: 12px;
  color: var(--steel-100);
  line-height: 1.5;
  // admin_notes accumulates one line per review / unpublish action, so
  // preserve the newlines instead of collapsing them into a single blob.
  white-space: pre-wrap;
}
.sub-notes strong { color: var(--accent); font-weight: 600; }

.sub-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-self: start;
}

.marketplace {
  display: block;
  margin-top: 0;
  min-height: 440px;
  animation: noir-marketplace-in 0.48s cubic-bezier(.22, 1, .36, 1) both;
}

.rail {
  position: relative;
  top: auto;
  z-index: 2;
  display: flex;
  align-items: flex-end;
  gap: 18px;
  margin-bottom: 22px;
  padding: 12px 14px;
  border-color: var(--border-subtle);
  border-radius: 20px;
  background: color-mix(in srgb, var(--bg-surface) 62%, transparent);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--border-subtle) 2.5%, transparent);
  backdrop-filter: blur(20px);
}

.rail-head {
  align-self: center;
  margin: 0 auto 0 2px;
  padding: 0 8px;
  font-family: var(--font-display), Georgia, serif;
  font-size: 21px;
  font-weight: 600;
  letter-spacing: -0.01em;
  text-transform: none;
  color: var(--text-primary);
}

.rail-section,
.rail-section + .rail-section {
  margin: 0;
}

.rail-label {
  padding: 0 6px 5px;
  border: 0;
  margin: 0;
  color: var(--accent-hover);
  font-size: 9px;
  letter-spacing: 0.14em;
}

.rail-nav {
  flex-direction: row;
  gap: 2px;
  padding: 4px;
  border: 1px solid color-mix(in srgb, var(--border-default) 10%, transparent);
  border-radius: 16px;
  background: color-mix(in srgb, var(--bg-surface) 72%, transparent);
}

.rail-item,
.rail-item.plain {
  display: flex;
  grid-template-columns: none;
  gap: 7px;
  min-height: 30px;
  padding: 0 11px;
  border: 0;
  border-radius: 12px;
  color: var(--text-dim);
  font-family: var(--font-body);
  font-size: 12px;
  white-space: nowrap;
  transition: color 0.2s, background 0.3s, box-shadow 0.3s, transform 0.58s linear(0, .0258, .09, .1763, .2732, .3724, .4683, .5573, .6376, .7082, .7689, .8202, .8628, .8976, .9256, .9476, .9648, .9778, .9875, .9945, .9994, 1.0026, 1.0047, 1.0058, 1.0062, 1.0062, 1.0059, 1.0055, 1.0049, 1.0043, 1.0036, 1.0031, 1.0025, 1.002, 1.0016, 1.0013, 1);
}

.rail-item:hover {
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--accent) 8%, transparent);
}

.rail-item.on {
  color: var(--text-primary);
  border: 0;
  background: linear-gradient(180deg, color-mix(in srgb, var(--accent) 28%, transparent), color-mix(in srgb, var(--accent) 12%, transparent));
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--accent-hover) 50%, transparent), 0 0 16px color-mix(in srgb, var(--accent) 18%, transparent);
}

.rail-item .dot {
  width: 6px;
  height: 6px;
  background: var(--accent);
  box-shadow: 0 0 7px color-mix(in srgb, var(--accent) 50%, transparent);
}

.rail-item.kind-files .dot {
  background: var(--kind-color, #3ea89f);
  box-shadow: 0 0 7px color-mix(in srgb, var(--kind-color, #3ea89f) 50%, transparent);
}

.rail-footer {
  display: none;
}

.content-head {
  margin-bottom: 18px;
}

.content-head h3 {
  font-family: var(--font-display), Georgia, serif;
  font-style: normal;
  font-size: 30px;
  color: var(--text-primary);
}

.search-box {
  min-height: 42px;
  padding: 0 14px;
  border: 0;
  border-radius: 13px;
  background: var(--bg-surface-alt);
  box-shadow: none;
}

.search-box:focus-within {
  background: var(--bg-input);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 30%, transparent);
}

.marketplace-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.search-wrap { position:relative; width:min(760px,100%); }

.submission-row,
.status,
.banner {
  border-color: var(--border-subtle);
  border-radius: 16px;
  background: color-mix(in srgb, var(--bg-surface) 3.5%, transparent);
}

.btn {
  border-radius: 15px;
}

@keyframes noir-marketplace-in {
  from { opacity: 0; transform: translateY(8px); filter: blur(8px); }
  to { opacity: 1; transform: none; filter: none; }
}

@media (max-width: 1100px) {
  .rail {
    align-items: flex-start;
    flex-direction: column;
  }

  .rail-head {
    align-self: flex-start;
    margin-bottom: 4px;
  }

  .rail-nav {
    flex-wrap: wrap;
  }
}

@media (max-width: 820px) {
  .marketplace-grid {
    grid-template-columns: 1fr;
  }
}
</style>
