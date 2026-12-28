// SPDX-License-Identifier: GPL-2.0-or-later
// Ports the item checks of MarketplacePublishWorker.publishPackageFromInput
// (pkg/sulla-desktop/agent/tools/marketplace/publish.ts) and the top-level checks of
// MarketplacePublishCoordinator.publishPackage (main/marketplace/publish.ts), using the
// REAL normalizeKind / toMarketplaceKind and FilesBundleValidator.validateSlug.
export class PackageItemRules {
  constructor({ normalizeKind, toMarketplaceKind, validator }) {
    this.normalizeKind = normalizeKind;
    this.toMarketplaceKind = toMarketplaceKind;
    this.validator = validator;
  }

  static async create() {
    const types = await import('@pkg/agent/tools/marketplace/types');
    const { FilesBundleValidator } = await import('@pkg/main/marketplace/FilesBundleValidator');

    return new PackageItemRules({ normalizeKind: types.normalizeKind, toMarketplaceKind: types.toMarketplaceKind, validator: new FilesBundleValidator() });
  }

  optionalString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  isStringArrayOrAbsent(value) {
    return value === undefined || (Array.isArray(value) && value.every(v => typeof v === 'string' && v.trim()));
  }

  /** @returns {string[]} errors */
  check(manifest) {
    const errors = [];
    const slugCheck = this.validator.validateSlug(manifest?.slug, 'Package slug');

    if (!slugCheck.ok) errors.push(slugCheck.error);
    if (!this.optionalString(manifest?.title)) errors.push('Package title is required');
    if (typeof manifest?.description !== 'string') errors.push('Package description must be a string');
    const items = Array.isArray(manifest?.items) ? manifest.items : [];

    if (items.length === 0) errors.push('Package contents must include at least one artifact');

    items.forEach((raw, index) => {
      const parsed = this.normalizeKind(raw?.kind);
      const mk = parsed ? this.toMarketplaceKind(parsed) : null;

      if (!mk || mk === 'package') { errors.push(`Package item ${ index } has invalid kind "${ String(raw?.kind ?? '') }".`); return; }
      const slug = this.optionalString(raw?.slug);
      const targetPath = this.optionalString(raw?.targetPath ?? raw?.target_path);
      const sourcePath = this.optionalString(raw?.sourcePath ?? raw?.source_path ?? raw?.folderPath ?? raw?.folder_path ?? raw?.path);

      if (mk !== 'files' && !slug) errors.push(`Package item ${ index } (${ mk }) is missing required field: slug.`);
      if (mk === 'files' && !slug && !targetPath && !sourcePath) errors.push(`Package item ${ index } (files) requires targetPath, sourcePath, or slug.`);
      if (mk === 'files' && targetPath) {
        const t = this.validator.validateTargetPath(targetPath);

        if (!t.ok) errors.push(`Package item ${ index } targetPath: ${ t.error }`);
      }
      for (const key of ['seedOnly', 'exclude']) {
        if (!this.isStringArrayOrAbsent(raw?.[key])) errors.push(`Package item ${ index } ${ key } must be an array of non-empty strings.`);
      }
      const known = new Set(['kind', 'slug', 'targetPath', 'target_path', 'sourcePath', 'source_path', 'folderPath', 'folder_path', 'path', 'collectionId', 'collection_id', 'seedOnly', 'seed_only', 'exclude', 'version']);

      for (const key of Object.keys(raw ?? {})) if (!known.has(key)) errors.push(`Package item ${ index } has field "${ key }" that the publish tool ignores.`);
    });

    return errors;
  }
}
