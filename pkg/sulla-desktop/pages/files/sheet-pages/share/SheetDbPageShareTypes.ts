// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SheetDbPublicPageRequest {
  collectionId:string;
  pageFileId:string;
  grantId:string;
}

export interface SheetDbPublicPageReceipt {
  linkId:string;
  url:string;
  publishedFileId:string;
  publishedPath:string;
}
