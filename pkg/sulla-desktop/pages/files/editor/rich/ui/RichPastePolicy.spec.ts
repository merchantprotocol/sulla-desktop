// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { RichPastePolicy } from './RichPastePolicy';

describe('RichPastePolicy',()=>{
  it('imports only text/plain and ignores rich clipboard payloads',()=>{
    // risk: paste-node whitelist — arbitrary HTML/RTF must never become editor nodes.
    const formats:string[]=[];
    const policy=new RichPastePolicy();
    const text=policy.textFrom({getData(format){formats.push(format);return format==='text/plain'?'safe text':'<script>unsafe</script>'}} as unknown as DataTransfer);
    expect(text).toBe('safe text');
    expect(formats).toEqual(['text/plain']);
  });

  it('treats a missing clipboard as an empty paste',()=>{
    // risk: paste-node whitelist — an unavailable clipboard must not insert a guessed payload.
    expect(new RichPastePolicy().textFrom(null)).toBe('');
  });
});
