// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Sulla Marketplace HTTP client.
 *
 * Thin wrappers over the sulla-workers marketplace endpoints. Auth is
 * resolved via `getCurrentAccessToken()` (auto-refresh included), so
 * callers never hand tokens around manually.
 *
 * Endpoints covered:
 *
 *   GET    /marketplace/templates/:id          fetchTemplateDetail
 *   GET    /marketplace/templates/:id/download downloadBundleToFile / downloadTemplatePayload
 *   POST   /marketplace/submit-manifest        submitManifest
 *   PUT    /marketplace/templates/:id/bundle   uploadBundle
 *   GET    /marketplace/mine                   listMySubmissions
 *   DELETE /marketplace/templates/:id          takedownTemplate
 *
 * Admin routes are out of scope here (those live on sulla-admin with
 * a static Bearer key).
 *
 * Every call that hits an authenticated endpoint will:
 *  1. Pull the current access token from sullaCloudAuth.
 *  2. On 401, force a refresh and retry once.
 *  3. Throw a descriptive error if still failing — callers log + surface.
 */
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

import { CLOUD_API_BASE } from '@pkg/main/cloud/cloudEndpoints';
import { cloudRequest, isCloudSignedIn } from '@pkg/main/cloud/cloudFetch';
import { MarketplaceBrowseRowMapper, type MarketplaceListingFacets } from '@pkg/main/marketplace/MarketplaceBrowseRowMapper';
import type { FilesSummary } from '@pkg/main/marketplace/filesBundleTypes';
import type { MarketplaceDownloadHeaders } from '@pkg/main/marketplace/signature';
import { usesContainerVaultAuthority } from '@pkg/vault-broker';
import Logging from '@pkg/utils/logging';
import type { MarketplaceKind } from '@pkg/composables/marketplaceKinds';

const console = Logging.background;

/**
 * Base URL for the marketplace API. Must match the one used by
 * `sullaCloudAuth.ts` so the JWT is valid for this host.
 */
export const MARKETPLACE_API_BASE = CLOUD_API_BASE;
const API_BASE = MARKETPLACE_API_BASE;
const DEFAULT_MAX_PAYLOAD_BYTES = 50 * 1024 * 1024;

// ─── Types mirroring the marketplace response shapes ────────────────
// Kept minimal — we only type what our callers consume. The marketplace
// agent is authoritative for the full schemas (see docs/marketplace/).

export type { MarketplaceKind } from '@pkg/composables/marketplaceKinds';
export type { MarketplaceDownloadHeaders } from '@pkg/main/marketplace/signature';

export interface DownloadedMarketplacePayload {
  bytes:   Buffer;
  headers: MarketplaceDownloadHeaders;
}

export interface DownloadedMarketplaceBundleFile {
  size:    number;
  headers: MarketplaceDownloadHeaders;
}

export interface MarketplaceTemplateDetail {
  id:                   string;
  kind:                 MarketplaceKind;
  slug:                 string;
  name:                 string;
  description?:         string | null;
  version:              string;
  author_user_id:       string;
  author_display?:      string | null;
  tags?:                string[];
  status:               'pending' | 'approved' | 'rejected';
  bundle_status:        'pending' | 'uploaded' | 'missing';
  bundle_size?:         number;
  download_count?:      number;
  created_at:           string;
  updated_at:           string;
  manifest:             Record<string, unknown>;
  filesSummary?:        FilesSummary | null;
  files?:               FilesSummary | null;
  price_cents?:            number | null;
  currency?:               string | null;
  is_paid?:                boolean;
  owned?:                  boolean;
  video_url?:              string | null;
  video_duration_seconds?: number | null;
  poster_url?:             string | null;
  photos?:                 string[];
  requires_apps?:          string[];
  approval_mode?:          'drafts_only' | 'acts' | null;
  topic?:                  string | null;
}

export interface SubmitManifestResult {
  id:                string;
  slug:              string;
  bundle_status:     'pending';
  bundle_upload_url: string;
}

export interface UploadBundleResult {
  id:            string;
  bundle_status: 'uploaded';
  bundle_size:   number;
  status:        'pending' | 'approved';
}

/** A row returned by GET /marketplace/mine. Superset of the public fields —
 *  /mine also surfaces admin_notes and reviewed_at because the author has
 *  legitimate reason to see review feedback on their own submissions. */
export interface MySubmissionRow {
  id:                   string;
  kind:                 MarketplaceKind;
  slug:                 string;
  name:                 string;
  description?:         string | null;
  version:              string;
  author_user_id:       string;
  author_display?:      string | null;
  tags:                 string[];
  status:               'pending' | 'approved' | 'rejected';
  bundle_status:        'pending' | 'uploaded' | 'missing';
  bundle_size?:         number | null;
  download_count?:      number;
  featured?:            boolean;
  tagline?:             string | null;
  category?:            string | null;
  admin_notes?:         string | null;
  reviewed_at?:         string | null;
  created_at:           string;
  updated_at:           string;
}

export interface MySubmissionsPage {
  templates: MySubmissionRow[];
  total:     number;
  page:      number;
  limit:     number;
}

/** Server distinguishes the two outcomes so the UI can message correctly
 *  ("Withdrawn — kept for your records" vs "Deleted"). */
export interface TakedownResult {
  success: true;
  action:  'deleted' | 'withdrawn';
}

// ─── Helpers ────────────────────────────────────────────────────────

function extractDownloadHeaders(res: Response): MarketplaceDownloadHeaders {
  return {
    integrity:   res.headers.get('x-sulla-integrity'),
    signature:   res.headers.get('x-sulla-signature'),
    contentType: res.headers.get('content-type'),
  };
}

async function authHeaders(): Promise<Record<string, string>> {
  if (usesContainerVaultAuthority()) {
    if (!await isCloudSignedIn()) throw new Error('Not signed in to Sulla Cloud — cannot call marketplace API');
    return {};
  }
  const { getCurrentAccessToken } = await import('@pkg/main/sullaCloudAuth');
  const token = await getCurrentAccessToken();
  if (!token) {
    throw new Error('Not signed in to Sulla Cloud — cannot call marketplace API');
  }

  return { Authorization: `Bearer ${ token }` };
}

/**
 * One retry on 401 — the token may have expired between `authHeaders()`
 * and the actual request. `getCurrentAccessToken` already refreshes
 * when <60s to expiry, but refresh failures, clock skew, and revocation
 * still surface as 401; retrying once covers the common case cleanly.
 */
async function fetchWithAuthRetry(
  url:  string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = { ...(init.headers ?? {}), ...(await authHeaders()) };
  const path = new URL(url).pathname + new URL(url).search;
  let res = usesContainerVaultAuthority()
    ? await cloudRequest(init.method ?? 'GET', path, { headers: headers as Record<string, string>, body: init.body, responseType: 'json' })
    : await fetch(url, { ...init, headers });

  if (res.status === 401) {
    // Force a refresh by reading the token again (getCurrentAccessToken
    // refreshes lazily when expired). Then retry once.
    const retryHeaders = { ...(init.headers ?? {}), ...(await authHeaders()) };
    res = usesContainerVaultAuthority()
      ? await cloudRequest(init.method ?? 'GET', path, { headers: retryHeaders as Record<string, string>, body: init.body, responseType: 'json' })
      : await fetch(url, { ...init, headers: retryHeaders });
  }

  return res;
}

async function readJsonOrThrow<T>(res: Response, context: string): Promise<T> {
  const text = await res.text();
  if (!res.ok) {
    let errorMsg = `${ res.status } ${ res.statusText }`;
    try {
      const body = JSON.parse(text) as { error?: string };
      if (body?.error) errorMsg = body.error;
    } catch { /* non-JSON body; fall back to status */ }
    throw new Error(`[${ context }] ${ errorMsg }`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`[${ context }] response was not valid JSON`);
  }
}

// ─── Public reads ───────────────────────────────────────────────────
// Browse / detail / download are public on the server. Send the JWT when
// the user is signed in (harmless, and future-proof for per-user fields),
// but never require it — the agent's marketplace tools and signed-out
// flows depend on these working without a session.

export interface BrowseOptions {
  kind?:     MarketplaceKind;
  kinds?:    MarketplaceKind[];
  q?:        string;
  category?: string;
  sort?:     'popular' | 'newest' | 'featured';
  page?:     number;
  limit?:    number;
}

export interface BrowseRow extends Omit<MarketplaceTemplateDetail, 'manifest'>, MarketplaceListingFacets {
  tagline?:    string | null;
  category?:   string | null;
  featured?:   boolean;
  hero_media?: { type: string; url: string; poster?: string } | null;
}

export interface BrowsePage {
  templates: BrowseRow[];
  total:     number;
  page:      number;
  limit:     number;
}

export interface MarketplaceTopic {
  key: string; label: string; blurb: string; icon: string; grp: 'job' | 'industry';
  sort_order: number; active: number; package_count: number;
}

async function optionalAuthHeaders(): Promise<Record<string, string>> {
  try {
    if (usesContainerVaultAuthority()) return {};
    const { getCurrentAccessToken } = await import('@pkg/main/sullaCloudAuth');
    const token = await getCurrentAccessToken();

    return token ? { Authorization: `Bearer ${ token }` } : {};
  } catch {
    return {};
  }
}

export async function publicFetch(pathAndQuery: string): Promise<Response> {
  // Bundle downloads are public and not on the vault allowlist; anything the
  // vault refuses (or a locked vault) falls back to an anonymous fetch.
  if (usesContainerVaultAuthority() && !pathAndQuery.split('?')[0].endsWith('/download')) {
    try {
      if (await isCloudSignedIn()) return await cloudRequest('GET', pathAndQuery);
    } catch { /* fall through to anonymous fetch */ }
  }
  return fetch(`${ API_BASE }${ pathAndQuery }`, { headers: await optionalAuthHeaders() });
}

/**
 * Bounded downloader for `GET /marketplace/templates/:id/download` that always
 * captures `X-Sulla-Integrity` and `X-Sulla-Signature` response headers (MF-1)
 * for manifest-vs-download TOCTOU verification.
 */
export class MarketplaceDownloadClient {
  constructor(
    private readonly fetchPublic: (pathAndQuery: string) => Promise<Response> = publicFetch,
  ) {}

  async downloadPayload(
    templateId: string,
    maxBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  ): Promise<DownloadedMarketplacePayload> {
    const res = await this.fetchPublic(`/marketplace/templates/${ encodeURIComponent(templateId) }/download`);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[downloadTemplatePayload] ${ res.status } ${ res.statusText }${ errText ? ` — ${ errText.slice(0, 200) }` : '' }`);
    }
    const headers = extractDownloadHeaders(res);

    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new Error(`download exceeded max bundle size (${ maxBytes } bytes)`);
      }
      return { bytes: buf, headers };
    }

    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`download exceeded max bundle size (${ maxBytes } bytes)`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    return {
      bytes: Buffer.concat(chunks, received),
      headers,
    };
  }

  async downloadBundleToFileWithHeaders(
    templateId: string,
    destFile:   string,
  ): Promise<DownloadedMarketplaceBundleFile> {
    const url = `${ API_BASE }/marketplace/templates/${ encodeURIComponent(templateId) }/download`;
    let res: Response;
    if (usesContainerVaultAuthority()) {
      res = await fetch(url);
    } else {
      res = await fetchWithAuthRetry(url, { method: 'GET' });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`[downloadBundleToFile] ${ res.status } ${ res.statusText }${ errText ? ` — ${ errText.slice(0, 200) }` : '' }`);
    }
    if (!res.body) {
      throw new Error('[downloadBundleToFile] empty response body');
    }

    const headers = extractDownloadHeaders(res);
    await fs.promises.mkdir(path.dirname(destFile), { recursive: true });
    const out = fs.createWriteStream(destFile);
    const nodeStream = Readable.fromWeb(res.body as any);
    await pipeline(nodeStream, out);

    const stats = await fs.promises.stat(destFile);
    console.log(`[marketplace] downloaded bundle tpl=${ templateId } → ${ destFile } (${ stats.size } bytes)`);

    return { size: stats.size, headers };
  }
}

export async function browseTemplates(
  opts: BrowseOptions = {},
  mapper: MarketplaceBrowseRowMapper = new MarketplaceBrowseRowMapper(),
): Promise<BrowsePage> {
  const qs = new URLSearchParams();
  if (opts.kind) qs.set('kind', opts.kind);
  if (opts.kinds?.length) qs.set('kinds', opts.kinds.join(','));
  if (opts.q) qs.set('q', opts.q);
  if (opts.category) qs.set('category', opts.category);
  if (opts.sort) qs.set('sort', opts.sort);
  if (opts.page) qs.set('page', String(opts.page));
  if (opts.limit) qs.set('limit', String(opts.limit));
  const query = qs.toString();
  const res = await publicFetch(`/marketplace/browse${ query ? `?${ query }` : '' }`);

  const page = await readJsonOrThrow<BrowsePage>(res, 'browseTemplates');

  return { ...page, templates: page.templates.map(row => mapper.map(row)) };
}

export async function fetchMarketplaceTopics(): Promise<MarketplaceTopic[]> {
  const res = await publicFetch('/marketplace/topics');
  const body = await readJsonOrThrow<{ topics: MarketplaceTopic[] }>(res, 'fetchMarketplaceTopics');

  return body.topics;
}

export async function fetchPublicTemplate(templateId: string): Promise<MarketplaceTemplateDetail> {
  const res = await publicFetch(`/marketplace/templates/${ encodeURIComponent(templateId) }`);
  const body = await readJsonOrThrow<{ template: MarketplaceTemplateDetail }>(res, 'fetchPublicTemplate');

  return new MarketplaceBrowseRowMapper().map(body.template) as MarketplaceTemplateDetail;
}

export interface MarketplaceCheckoutSession { url: string; sessionId: string }

/** Start the Workers-hosted checkout session using the current Cloud session. */
export async function createMarketplaceCheckout(templateId: string): Promise<MarketplaceCheckoutSession> {
  const url = `${ API_BASE }/marketplace/templates/${ encodeURIComponent(templateId) }/checkout`;
  const res = await fetchWithAuthRetry(url, { method: 'POST' });
  const body = await readJsonOrThrow<MarketplaceCheckoutSession>(res, 'createMarketplaceCheckout');
  if (typeof body.url !== 'string' || typeof body.sessionId !== 'string') throw new Error('[createMarketplaceCheckout] invalid checkout response');
  return body;
}

/** Ownership is confirmed only by the authenticated Workers entitlement endpoint. */
export async function fetchMarketplaceEntitlements(): Promise<{ entitlements: Record<string, unknown>[] }> {
  const res = await fetchWithAuthRetry(`${ API_BASE }/marketplace/entitlements`, { method: 'GET' });
  return readJsonOrThrow<{ entitlements: Record<string, unknown>[] }>(res, 'fetchMarketplaceEntitlements');
}

/**
 * Resolve a (kind, slug) pair to the approved template the marketplace
 * would serve for it. Slugs aren't unique server-side (a re-submission gets
 * a new row), so pick the most recently updated approved row.
 */
export async function findTemplateBySlug(kind: MarketplaceKind, slug: string): Promise<BrowseRow | null> {
  const page = await browseTemplates({ kind, q: slug, sort: 'newest', limit: 100 });
  const matches = page.templates.filter(t => t.kind === kind && t.slug === slug);

  return matches[0] ?? null;
}

// ─── Public API ─────────────────────────────────────────────────────

/**
 * Fetch the full detail for an approved marketplace template, including
 * the inlined sulla/v3 manifest. Used by the install flow to decide
 * which kind-specific landing handler to invoke without having to crack
 * the zip first.
 */
export async function fetchTemplateDetail(
  templateId: string,
): Promise<MarketplaceTemplateDetail> {
  const url = `${ API_BASE }/marketplace/templates/${ encodeURIComponent(templateId) }`;
  const res = await fetchWithAuthRetry(url, { method: 'GET' });
  const body = await readJsonOrThrow<{ template: MarketplaceTemplateDetail }>(
    res,
    'fetchTemplateDetail',
  );

  return new MarketplaceBrowseRowMapper().map(body.template) as MarketplaceTemplateDetail;
}

/**
 * Download raw template payload (`bundle.zip` or `payload.json`) into memory
 * with bounded size enforcement and MF-1 `X-Sulla-Integrity` / `X-Sulla-Signature`
 * header capture.
 */
export async function downloadTemplatePayload(
  templateId: string,
  maxBytes = DEFAULT_MAX_PAYLOAD_BYTES,
): Promise<DownloadedMarketplacePayload> {
  return new MarketplaceDownloadClient().downloadPayload(templateId, maxBytes);
}

/**
 * Download a bundle zip to `destFile` and return both byte count and MF-1
 * signature/integrity response headers.
 */
export async function downloadBundleToFileWithHeaders(
  templateId: string,
  destFile:   string,
): Promise<DownloadedMarketplaceBundleFile> {
  return new MarketplaceDownloadClient().downloadBundleToFileWithHeaders(templateId, destFile);
}

/**
 * Download a bundle zip to `destFile`. Streams the response body to
 * disk so we don't buffer 25 MB in memory. Creates the parent dir if
 * it doesn't exist. Returns the byte count written.
 */
export async function downloadBundleToFile(
  templateId: string,
  destFile:   string,
): Promise<number> {
  const { size } = await downloadBundleToFileWithHeaders(templateId, destFile);

  return size;
}

/**
 * POST /submit-manifest. Lands a pending row in D1. Caller must
 * immediately follow up with `uploadBundle(id, zipPath)` to enter the
 * review queue.
 */
export async function submitManifest(payload: {
  kind:         MarketplaceKind;
  name:         string;
  description?: string;
  version?:     string;
  tags?:        string[];
  manifest:     Record<string, unknown>;
}): Promise<SubmitManifestResult> {
  const url = `${ API_BASE }/marketplace/submit-manifest`;
  const res = await fetchWithAuthRetry(url, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(payload),
  });
  const body = await readJsonOrThrow<{ template: SubmitManifestResult }>(
    res,
    'submitManifest',
  );

  console.log(`[marketplace] submitted manifest kind=${ payload.kind } name="${ payload.name }" → ${ body.template.id }`);

  return body.template;
}

/**
 * PUT /templates/:id/bundle. Streams the zip from disk. On success the
 * row flips bundle_status='uploaded' and enters the admin review queue.
 */
export async function uploadBundle(
  templateId: string,
  zipPath:    string,
): Promise<UploadBundleResult> {
  const stats = await fs.promises.stat(zipPath);
  if (!stats.isFile()) {
    throw new Error(`[uploadBundle] ${ zipPath } is not a file`);
  }

  const url = `${ API_BASE }/marketplace/templates/${ encodeURIComponent(templateId) }/bundle`;

  // node-fetch / undici accept a web ReadableStream in body; building one
  // from a node stream keeps memory bounded for the 25 MB cap.
  const nodeStream = fs.createReadStream(zipPath);

  const webStream = Readable.toWeb(nodeStream);

  const res = await fetchWithAuthRetry(url, {
    method:  'PUT',
    headers: {
      'Content-Type':   'application/zip',
      'Content-Length': String(stats.size),
    },
    body:     webStream,
    // undici requires duplex:'half' for streaming request bodies.
    duplex:   'half',
  } as any);

  const body = await readJsonOrThrow<{ template: UploadBundleResult }>(
    res,
    'uploadBundle',
  );

  console.log(`[marketplace] uploaded bundle tpl=${ templateId } → bundle_status=${ body.template.bundle_status } size=${ body.template.bundle_size }`);

  return body.template;
}

/**
 * GET /marketplace/mine. Returns every submission authored by the signed-in
 * user — pending / approved / rejected — so the desktop can render a
 * "My Submissions" view without a second request per row.
 *
 * Pagination mirrors the server: 1-indexed pages, server clamps limit to
 * [1, 100] regardless of what we ask for.
 */
export async function listMySubmissions(
  page = 1,
  limit = 50,
): Promise<MySubmissionsPage> {
  const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
  const url = `${ API_BASE }/marketplace/mine?${ qs.toString() }`;
  const res = await fetchWithAuthRetry(url, { method: 'GET' });

  return readJsonOrThrow<MySubmissionsPage>(res, 'listMySubmissions');
}

/**
 * DELETE /marketplace/templates/:id. User-initiated takedown of their own
 * submission. Server enforces author == caller; callers only need the id.
 *
 * Result shape tells the UI whether the row was hard-deleted (pending /
 * rejected submissions — never publicly visible after this) or soft
 * withdrawn (approved submissions — row stays so the author can see
 * "I withdrew this" in /mine, but the bundle is gone and the browse
 * feed won't serve it).
 */
export async function takedownTemplate(
  templateId: string,
): Promise<TakedownResult> {
  const url = `${ API_BASE }/marketplace/templates/${ encodeURIComponent(templateId) }`;
  const res = await fetchWithAuthRetry(url, { method: 'DELETE' });
  const body = await readJsonOrThrow<TakedownResult>(res, 'takedownTemplate');

  console.log(`[marketplace] takedown tpl=${ templateId } → ${ body.action }`);

  return body;
}
