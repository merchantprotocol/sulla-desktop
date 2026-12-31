// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface RichLinkCandidate { href:string; title:string; path?:string; kind:'file'|'web' }

/** Keeps file destinations ahead of web suggestions and validates link edits. */
export class RichLinkPopoverModel {
  private candidateSet:readonly RichLinkCandidate[];
  private queryText='';
  private pickedHref='';

  constructor(candidates:readonly RichLinkCandidate[],href=''){this.candidateSet=candidates;this.queryText=href;this.pickedHref=href}
  get query():string{return this.queryText}
  get href():string{return this.pickedHref}
  get fileCandidates():readonly RichLinkCandidate[]{return this.filtered.filter(item=>item.kind==='file')}
  get webCandidates():readonly RichLinkCandidate[]{return this.filtered.filter(item=>item.kind==='web')}
  get hasDestination():boolean{return Boolean(this.pickedHref.trim())}
  replaceCandidates(candidates:readonly RichLinkCandidate[]):void{this.candidateSet=candidates}
  setQuery(value:string):void{this.queryText=value;this.pickedHref=value.trim()}
  choose(candidate:RichLinkCandidate):void{this.queryText=candidate.href;this.pickedHref=candidate.href}
  clear():void{this.queryText='';this.pickedHref=''}
  private get filtered():readonly RichLinkCandidate[]{
    const query=this.queryText.trim().toLowerCase();
    const matches=this.candidateSet.filter(item=>!query||`${item.title} ${item.path||''} ${item.href}`.toLowerCase().includes(query));
    return [...matches.filter(item=>item.kind==='file'),...matches.filter(item=>item.kind==='web')];
  }
}
