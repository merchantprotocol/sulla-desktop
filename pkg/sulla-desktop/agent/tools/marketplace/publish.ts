// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { getMarketplaceClient, isAuthError, SIGN_IN_HINT } from './MarketplaceClient';
import { KINDS_HELP, normalizeKind, toMarketplaceKind } from './types';

import type { PackagePublishItemInput } from '@pkg/main/marketplace/publish';

/**
 * Publish a local artifact, Sulla Files folder (`kind: 'files'`), or multi-item
 * package (`kind: 'package'`) to the marketplace using the shared publish
 * pipeline: strict validation + secret/PII sanitization -> canonical zip ->
 * submit -> conditional bundle upload. Listings start as `pending` until
 * an admin approves them.
 */
export class MarketplacePublishWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const normalizedKind = normalizeKind(input?.kind);

    if (normalizedKind === 'package') {
      return await this.publishPackageFromInput(input);
    }

    if (normalizedKind === 'files') {
      return await this.publishFilesFromInput(input);
    }

    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';
    const version = typeof input?.version === 'string' && input.version.trim() ? input.version.trim() : undefined;

    if (!normalizedKind) {
      return { successBoolean: false, responseString: `Missing or invalid "kind". Must be one of: ${ KINDS_HELP }.` };
    }
    if (!slug) {
      return { successBoolean: false, responseString: 'Missing required field: slug.' };
    }

    return await this.publishFrom(normalizedKind, slug, version, String(input.kind));
  }

  private async publishPackageFromInput(input: any): Promise<ToolResponse> {
    try {
      const { publishPackage } = await import('@pkg/main/marketplace/publish');
      const rawItems = Array.isArray(input?.items) ? input.items : [];
      const items: PackagePublishItemInput[] = [];

      for (let index = 0; index < rawItems.length; index++) {
        const raw = rawItems[index];
        const parsedKind = normalizeKind(raw?.kind);
        const marketplaceKind = parsedKind ? toMarketplaceKind(parsedKind) : null;

        if (!marketplaceKind || marketplaceKind === 'package') {
          return {
            successBoolean: false,
            responseString: `Package item ${ index } has invalid kind "${ String(raw?.kind ?? '') }".`,
          };
        }

        const itemSlug = typeof raw?.slug === 'string' ? raw.slug.trim() : '';
        const targetPath = this.optionalString(raw?.targetPath ?? raw?.target_path);
        const sourcePath = this.optionalString(raw?.sourcePath ?? raw?.source_path ?? raw?.folderPath ?? raw?.folder_path ?? raw?.path);

        if (marketplaceKind !== 'files' && !itemSlug) {
          return {
            successBoolean: false,
            responseString: `Package item ${ index } (${ marketplaceKind }) is missing required field: slug.`,
          };
        }

        if (marketplaceKind === 'files' && !itemSlug && !targetPath && !sourcePath) {
          return {
            successBoolean: false,
            responseString: `Package item ${ index } (files) requires targetPath, sourcePath, or slug.`,
          };
        }

        items.push({
          kind:         marketplaceKind,
          slug:         itemSlug,
          ...(targetPath ? { targetPath } : {}),
          ...(sourcePath ? { sourcePath } : {}),
          ...(this.optionalString(raw?.collectionId ?? raw?.collection_id) ? { collectionId: this.optionalString(raw?.collectionId ?? raw?.collection_id) } : {}),
          ...(this.optionalStringArray(raw?.seedOnly ?? raw?.seed_only) ? { seedOnly: this.optionalStringArray(raw?.seedOnly ?? raw?.seed_only) } : {}),
          ...(this.optionalStringArray(raw?.exclude) ? { exclude: this.optionalStringArray(raw?.exclude) } : {}),
          ...(this.optionalString(raw?.version) ? { version: this.optionalString(raw?.version) } : {}),
        });
      }

      const result = await publishPackage({
        slug:        String(input?.slug ?? '').trim(),
        title:       String(input?.title ?? '').trim(),
        description: String(input?.description ?? ''),
        line:        this.optionalString(input?.line),
        topic:       this.optionalString(input?.topic),
        version:     this.optionalString(input?.version),
        items,
      });

      return {
        successBoolean: true,
        responseString: `Submitted package/${ result.slug } as ${ result.templateId } (bundle ${ result.bundle_size } bytes). Status: ${ result.status }.`,
      };
    } catch (err) {
      if (isAuthError(err)) return { successBoolean: false, responseString: `Publishing needs a Sulla Cloud session. ${ SIGN_IN_HINT }` };

      return { successBoolean: false, responseString: `Publish failed: ${ (err as Error).message }` };
    }
  }

  private async publishFilesFromInput(input: any): Promise<ToolResponse> {
    const slug = this.optionalString(input?.slug) ?? '';
    const targetPath = this.optionalString(input?.targetPath ?? input?.target_path);
    const sourcePath = this.optionalString(input?.sourcePath ?? input?.source_path ?? input?.folderPath ?? input?.folder_path ?? input?.path);

    if (!slug && !targetPath && !sourcePath) {
      return {
        successBoolean: false,
        responseString: 'Publishing kind "files" requires targetPath (e.g. "Dashboards/my-app"), sourcePath, or slug.',
      };
    }

    try {
      const { publishLocalArtifact } = await import('@pkg/main/marketplace/publish');
      const overrides = {
        ...(this.optionalString(input?.name) ? { name: this.optionalString(input?.name) } : {}),
        ...(typeof input?.description === 'string' ? { description: input.description } : {}),
        ...(this.optionalString(input?.version) ? { version: this.optionalString(input?.version) } : {}),
        ...(this.optionalStringArray(input?.tags) ? { tags: this.optionalStringArray(input?.tags) } : {}),
      };

      const res = await publishLocalArtifact({
        kind:         'files',
        slug,
        targetPath,
        sourcePath,
        collectionId: this.optionalString(input?.collectionId ?? input?.collection_id),
        seedOnly:     this.optionalStringArray(input?.seedOnly ?? input?.seed_only),
        exclude:      this.optionalStringArray(input?.exclude),
        overrides:    Object.keys(overrides).length > 0 ? overrides : undefined,
      });

      const targetLabel = res.targetPath ? ` (${ res.targetPath })` : '';

      return {
        successBoolean: true,
        responseString: `Submitted files/${ res.slug }${ targetLabel } to the marketplace as ${ res.templateId } (bundle ${ res.bundle_size } bytes).\n` +
          `Status: ${ res.status } — it goes live once an admin approves it. Track it with \`sulla marketplace/list_published '{}'\`.` +
          (res.warnings?.length ? `\nWarning: ${ res.warnings.join(' ') }` : ''),
      };
    } catch (err) {
      if (isAuthError(err)) return { successBoolean: false, responseString: `Publishing needs a Sulla Cloud session. ${ SIGN_IN_HINT }` };

      return { successBoolean: false, responseString: `Publish failed: ${ (err as Error).message }` };
    }
  }

  private async publishFrom(
    kind: Exclude<NonNullable<ReturnType<typeof normalizeKind>>, 'package' | 'files'>,
    slug: string,
    version: string | undefined,
    kindLabel: string,
  ): Promise<ToolResponse> {
    try {
      const res = await getMarketplaceClient().publish(kind, slug, version);

      return {
        successBoolean: true,
        responseString: `Submitted ${ kindLabel }/${ slug } to the marketplace as ${ res.templateId } (bundle ${ res.bundle_size } bytes).\n` +
          `Status: ${ res.status } — it goes live once an admin approves it. Track it with \`sulla marketplace/list_published '{}'\`.` +
          (res.warnings?.length ? `\nWarning: ${ res.warnings.join(' ') }` : ''),
      };
    } catch (err) {
      if (isAuthError(err)) return { successBoolean: false, responseString: `Publishing needs a Sulla Cloud session. ${ SIGN_IN_HINT }` };

      return { successBoolean: false, responseString: `Publish failed: ${ (err as Error).message }` };
    }
  }

  private optionalString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();

    return trimmed ? trimmed : undefined;
  }

  private optionalStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;

    return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
  }
}
