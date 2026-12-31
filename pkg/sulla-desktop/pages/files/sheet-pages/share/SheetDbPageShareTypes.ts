// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDbColumn, SheetDbPageGrant, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

export interface SheetDbPublicPageRequest {
  collectionId:string;
  title:string;
  grant:SheetDbPageGrant;
  columns:SheetDbColumn[];
  rows:SheetDbRow[];
}

export interface SheetDbPublicPageReceipt {
  linkId:string;
  url:string;
  publishedFileId:string;
  publishedPath:string;
}
