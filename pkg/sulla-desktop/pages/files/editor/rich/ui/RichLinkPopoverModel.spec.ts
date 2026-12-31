// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { RichLinkPopoverModel, type RichLinkCandidate } from './RichLinkPopoverModel';

const candidates:RichLinkCandidate[]=[
  {kind:'web',title:'Website',href:'https://example.com'},
  {kind:'file',title:'Roadmap.md',path:'docs/Roadmap.md',href:'../docs/Roadmap.md'},
  {kind:'file',title:'Readme.md',path:'Readme.md',href:'../Readme.md'},
];

describe('RichLinkPopoverModel',()=>{
  it('keeps Files candidates separate and ordered before web suggestions',()=>{
    // risk: navigation correctness — Cmd-K must offer a Files destination before web addresses.
    const model=new RichLinkPopoverModel(candidates);
    expect(model.fileCandidates.map(candidate=>candidate.title)).toEqual(['Roadmap.md','Readme.md']);
    expect(model.webCandidates.map(candidate=>candidate.href)).toEqual(['https://example.com']);
  });

  it('filters file and web destinations together without turning an empty query into a link',()=>{
    // risk: navigation correctness — filtered suggestions must not silently apply the wrong destination.
    const model=new RichLinkPopoverModel(candidates);
    expect(model.hasDestination).toBe(false);
    model.setQuery('roadmap');
    expect(model.fileCandidates.map(candidate=>candidate.href)).toEqual(['../docs/Roadmap.md']);
    expect(model.hasDestination).toBe(true);
  });
});
