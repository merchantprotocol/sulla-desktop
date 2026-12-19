// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Marketplace IPC handlers.
 *
 * Thin IPC layer over the Sulla Cloud marketplace API
 * (`main/marketplace/client.ts`) and the shared install pipeline
 * (`main/marketplace/install.ts`, also used by the agent's
 * `marketplace/*` tools):
 *
 *   marketplace-browse         → GET    /marketplace/browse
 *   marketplace-detail         → GET    /marketplace/templates/:id
 *   marketplace-install        → download + verify + install (or update in place)
 *   marketplace-installed      → what's installed locally from the marketplace
 *   marketplace-my-submissions → GET    /marketplace/mine
 *   marketplace-takedown       → DELETE /marketplace/templates/:id
 *   packages:install           → download raw payload + verify Ed25519 + install
 *   packages:update            → download raw payload + verify Ed25519 + update in place
 *   packages:uninstall         → remove package items & Files bundles (respects removeData)
 *   packages:set-active        → enable/disable package items (no-op for files)
 *
 * Reads are public on the server; the JWT is attached when the user is
 * signed in but not required. Whether the Marketplace tab asks users to
 * sign in first is a UI decision, not enforced here.
 */
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import Logging from '@pkg/utils/logging';

const console = Logging.background;
const ipcMainProxy = getIpcMainProxy(console);

const errorOf = (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) });

export function initSullaMarketplaceEvents(): void {
  ipcMainProxy.handle('marketplace-publish-package', async(_event, args: {
    slug:        string;
    title:       string;
    description: string;
    topic?:      string;
    version?:    string;
    items:       { kind: 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files'; slug: string }[];
  }) => {
    try {
      const { publishPackage } = await import('@pkg/main/marketplace/publish');
      return await publishPackage(args as any);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMainProxy.handle('packages:install', async(_event, input: { templateId?: string; overwrite?: boolean } = {}) => {
    const templateId = typeof input?.templateId === 'string' ? input.templateId.trim() : '';
    if (!templateId) return { ok: false, package: { slug: '', version: '' }, installed: [], error: 'packages:install requires templateId' };
    try {
      // MF-2: Always download raw payload bytes from GET /templates/:id/download and verify uniformly.
      const { downloadVerifyAndInstallPackage } = await import('@pkg/main/marketplace/install');
      const { result } = await downloadVerifyAndInstallPackage(templateId, {
        overwrite: input.overwrite === true,
      });
      return result;
    } catch (err) {
      console.error('[Sulla] packages:install failed:', err);
      return { ok: false, package: { slug: '', version: '' }, installed: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMainProxy.handle('packages:update', async(_event, input: { slug?: string; templateId?: string; overwrite?: boolean } = {}) => {
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    if (!slug) return { ok: false, error: 'packages:update requires slug' };
    try {
      let templateId = typeof input?.templateId === 'string' ? input.templateId.trim() : '';
      if (!templateId) {
        const { findTemplateBySlug } = await import('@pkg/main/marketplace/client');
        const listing = await findTemplateBySlug('package', slug);
        if (!listing) return { ok: false, error: `No approved marketplace package found for "${ slug }"` };
        templateId = listing.id;
      }
      const { downloadVerifyAndInstallPackage } = await import('@pkg/main/marketplace/install');
      const { result } = await downloadVerifyAndInstallPackage(templateId, {
        overwrite:    input.overwrite === true,
        update:       true,
        expectedSlug: slug,
      });
      return result;
    } catch (err) {
      console.error('[Sulla] packages:update failed:', err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMainProxy.handle('packages:uninstall', async(_event, input: { slug?: string; removeData?: boolean } = {}) => {
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    if (!slug) return { ok: false, removed: [], error: 'packages:uninstall requires slug' };
    try {
      const { uninstallPackage } = await import('@pkg/main/marketplace/databaseInstaller');
      return await uninstallPackage(slug, input.removeData === true);
    } catch (err) {
      console.error('[Sulla] packages:uninstall failed:', err);
      return { ok: false, removed: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMainProxy.handle('packages:set-active', async(_event, input: { slug?: string; active?: boolean } = {}) => {
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    if (!slug || typeof input.active !== 'boolean') return { ok: false, error: 'packages:set-active requires slug and active' };
    try {
      const { setPackageActive } = await import('@pkg/main/marketplace/databaseInstaller');
      return await setPackageActive(slug, input.active);
    } catch (err) {
      console.error('[Sulla] packages:set-active failed:', err);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMainProxy.handle('packages:list-installed', async() => {
    const { listInstalledPackages } = await import('@pkg/main/marketplace/databaseInstaller');
    // PackageManifest has no index signature; the IPC type declares manifest as Record<string, unknown>.
    return await listInstalledPackages() as any;
  });

  // ── Browse approved templates ──
  ipcMainProxy.handle('marketplace-browse', async(_event, opts = {}) => {
    try {
      const { browseTemplates } = await import('@pkg/main/marketplace/client');

      return await browseTemplates(opts) as any;
    } catch (err) {
      console.error('[Sulla] marketplace-browse failed:', err);

      return errorOf(err);
    }
  });

  ipcMainProxy.handle('marketplace-topics', async() => {
    try {
      const { fetchMarketplaceTopics } = await import('@pkg/main/marketplace/client');

      return { topics: await fetchMarketplaceTopics() } as any;
    } catch (err) {
      console.error('[Sulla] marketplace-topics failed:', err);

      return errorOf(err);
    }
  });

  // ── Template detail + full manifest ──
  ipcMainProxy.handle('marketplace-detail', async(_event, id: string) => {
    if (!id || typeof id !== 'string') {
      return { error: 'marketplace-detail requires a template id' };
    }
    try {
      const { fetchPublicTemplate } = await import('@pkg/main/marketplace/client');

      return { template: await fetchPublicTemplate(id) } as any;
    } catch (err) {
      console.error('[Sulla] marketplace-detail failed:', err);

      return errorOf(err);
    }
  });

  ipcMainProxy.handle('marketplace-checkout', async(_event, id: string) => {
    if (!id || typeof id !== 'string') return { error: 'marketplace-checkout requires a template id' };
    try {
      const { createMarketplaceCheckout } = await import('@pkg/main/marketplace/client');
      return await createMarketplaceCheckout(id);
    } catch (err) {
      console.error('[Sulla] marketplace-checkout failed:', err);
      return errorOf(err);
    }
  });

  ipcMainProxy.handle('marketplace-entitlements', async() => {
    try {
      const { fetchMarketplaceEntitlements } = await import('@pkg/main/marketplace/client');
      return await fetchMarketplaceEntitlements();
    } catch (err) {
      return errorOf(err);
    }
  });

  // ── Install (or update in place with { overwrite: true }) ──
  ipcMainProxy.handle('marketplace-install', async(_event, id: string, opts?: { overwrite?: boolean; replaces?: string }) => {
    if (!id || typeof id !== 'string') {
      return { error: 'marketplace-install requires a template id' };
    }
    try {
      const { installTemplate } = await import('@pkg/main/marketplace/install');

      return await installTemplate(id, {
        overwrite: opts?.overwrite === true,
        replaces:  typeof opts?.replaces === 'string' ? opts.replaces : undefined,
      });
    } catch (err) {
      console.error('[Sulla] marketplace-install failed:', err);

      return errorOf(err);
    }
  });

  ipcMainProxy.handle('marketplace-install-all', async(_event, id: string, opts?: { overwrite?: boolean; replaces?: string }) => {
    if (!id || typeof id !== 'string') return { error: 'marketplace-install-all requires a template id' };
    try {
      const { installTemplateWithDependencies } = await import('@pkg/main/marketplace/install');

      return await installTemplateWithDependencies(id, {
        overwrite: opts?.overwrite === true,
        replaces:  typeof opts?.replaces === 'string' ? opts.replaces : undefined,
      });
    } catch (err) {
      console.error('[Sulla] marketplace-install-all failed:', err);

      return errorOf(err);
    }
  });

  ipcMainProxy.handle('marketplace-resolve', async(_event, kind: string, slug: string) => {
    try {
      const { normalizeMarketplaceKind } = await import('@pkg/composables/marketplaceKinds');
      const { findTemplateBySlug } = await import('@pkg/main/marketplace/client');
      const normalizedKind = normalizeMarketplaceKind(kind);

      if (!normalizedKind) return { error: `Unknown marketplace kind: ${ kind }` };
      if (!slug || typeof slug !== 'string') return { error: 'marketplace-resolve requires a slug' };

      const listing = await findTemplateBySlug(normalizedKind, slug);

      return listing ? { template: { ...listing, tags: listing.tags ?? [] } } as any : { error: `No marketplace listing for ${ normalizedKind }/${ slug }` };
    } catch (err) {
      return errorOf(err);
    }
  });

  // ── Locally installed marketplace artifacts ──
  ipcMainProxy.handle('marketplace-installed', async() => {
    try {
      const { listInstalledIncludingAgents } = await import('@pkg/main/marketplace/install');

      return {
        installed: (await listInstalledIncludingAgents()).map(a => ({
          templateId: a.templateId,
          kind:       a.kind,
          slug:       a.slug,
          version:    a.version,
          path:       a.path,
        })),
      };
    } catch (err) {
      console.error('[Sulla] marketplace-installed failed:', err);

      return errorOf(err);
    }
  });

  // ── List the signed-in user's own submissions ──
  // Every status (pending, approved, rejected) so "My Submissions" can show
  // the full history with reviewer notes.
  ipcMainProxy.handle('marketplace-my-submissions', async(_event, opts: { page?: number; limit?: number } = {}) => {
    try {
      const { listMySubmissions } = await import('@pkg/main/marketplace/client');
      const page = typeof opts.page === 'number' && opts.page > 0 ? opts.page : 1;
      const limit = typeof opts.limit === 'number' && opts.limit > 0 ? opts.limit : 50;

      return await listMySubmissions(page, limit) as any;
    } catch (err) {
      console.error('[Sulla] marketplace-my-submissions failed:', err);

      return errorOf(err);
    }
  });

  // ── User-initiated takedown of their own submission ──
  // Server enforces caller == author. `action` is 'deleted' (pending or
  // already-rejected) or 'withdrawn' (approved → rejected, kept in /mine).
  ipcMainProxy.handle('marketplace-takedown', async(_event, id: string) => {
    if (!id || typeof id !== 'string') {
      return { error: 'marketplace-takedown requires a template id' };
    }
    try {
      const { takedownTemplate } = await import('@pkg/main/marketplace/client');

      return await takedownTemplate(id) as any;
    } catch (err) {
      console.error('[Sulla] marketplace-takedown failed:', err);

      return errorOf(err);
    }
  });

  console.log('[Sulla] Marketplace IPC handlers initialized');
}
