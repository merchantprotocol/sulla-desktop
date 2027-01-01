// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SheetDatabaseTypeIconPath {
  d:string;
  filled?:boolean;
}

/** Maps the stable database type names to small, stroke-based column icons. */
export class SheetDatabaseTypeIconRegistry {
  private readonly pathsByType:Readonly<Record<string, readonly SheetDatabaseTypeIconPath[]>> = {
    text:[{ d:'M3 3h10M8 3v10' }],
    number:[{ d:'M5 2.5 3.5 13.5M11.5 2.5 10 13.5M2.5 6h10.5M2 10h10.5' }],
    currency:[{ d:'M11.5 4.5c-.75-.8-1.9-1.25-3.4-1.25-1.8 0-3.1.95-3.1 2.25 0 1.35 1.15 1.95 3.2 2.45s3.2 1.05 3.2 2.35c0 1.4-1.25 2.45-3.3 2.45-1.35 0-2.7-.5-3.55-1.35M8 1.75v12.5' }],
    status:[{ d:'M8 13.25a5.25 5.25 0 1 0 0-10.5 5.25 5.25 0 0 0 0 10.5' },{ d:'M8 6.1a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8', filled:true }],
    person:[{ d:'M8 8a2.75 2.75 0 1 0 0-5.5A2.75 2.75 0 0 0 8 8ZM2.5 13.5c.35-2.25 2.55-3.5 5.5-3.5s5.15 1.25 5.5 3.5' }],
    date:[{ d:'M4.25 2v2.5M11.75 2v2.5M2.5 5.25h11M3.75 3.5h8.5c.7 0 1.25.55 1.25 1.25v7.5c0 .7-.55 1.25-1.25 1.25h-8.5c-.7 0-1.25-.55-1.25-1.25v-7.5c0-.7.55-1.25 1.25-1.25ZM5.25 8h.01M8 8h.01M10.75 8h.01M5.25 10.75h.01M8 10.75h.01' }],
    link:[{ d:'M10 13l4-4a3 3 0 0 0-4.24-4.24L7.64 6.88M6 3 2 7a3 3 0 0 0 4.24 4.24l2.12-2.12' }],
    rollup:[{ d:'M2.5 3.25h11M2.5 6.5h11M2.5 9.75h7M2.5 13h4' }],
    files:[{ d:'M5.75 8.75 10.5 4a2.12 2.12 0 0 1 3 3l-6.25 6.25a3.18 3.18 0 0 1-4.5-4.5l6-6' }],
    checkbox:[{ d:'M3.25 2.75h9.5c.55 0 1 .45 1 1v9.5c0 .55-.45 1-1 1h-9.5c-.55 0-1-.45-1-1v-9.5c0-.55.45-1 1-1ZM4.75 8l2.1 2.1 4.4-4.35' }],
    url:[{ d:'M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11ZM2.75 8h10.5M8 2.5c1.4 1.5 2.1 3.3 2.1 5.5s-.7 4-2.1 5.5C6.6 12 5.9 10.2 5.9 8s.7-4 2.1-5.5Z' }],
    contact:[{ d:'M4.3 2.75h2.1l1.05 3.1-1.35 1.1a9.4 9.4 0 0 0 3.05 3.05l1.1-1.35 3.1 1.05v2.1c0 .65-.55 1.2-1.2 1.15A11.3 11.3 0 0 1 3.15 3.95c-.05-.65.5-1.2 1.15-1.2Z' }],
  };

  paths(type:string):readonly SheetDatabaseTypeIconPath[] {
    return this.pathsByType[type] ?? this.pathsByType.text ?? [];
  }
}
