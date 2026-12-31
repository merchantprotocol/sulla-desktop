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
  private activeCandidateIndex=-1;

  constructor(candidates:readonly RichLinkCandidate[],href=''){this.candidateSet=candidates;this.queryText=href;this.pickedHref=href}
  get query():string{return this.queryText}
  get href():string{return this.pickedHref}
  get activeHref():string{
    const all=this.filtered;
    return this.activeCandidateIndex>=0&&this.activeCandidateIndex<all.length?all[this.activeCandidateIndex].href:this.pickedHref;
  }
  get fileCandidates():readonly RichLinkCandidate[]{return this.filtered.filter(item=>item.kind==='file')}
  get webCandidates():readonly RichLinkCandidate[]{return this.filtered.filter(item=>item.kind==='web')}
  get hasDestination():boolean{return Boolean(this.pickedHref.trim())}
  replaceCandidates(candidates:readonly RichLinkCandidate[]):void{this.candidateSet=candidates;this.activeCandidateIndex=-1}
  setQuery(value:string):void{
    this.queryText=value;
    this.pickedHref=value.trim();
    this.activeCandidateIndex=-1;
  }
  moveSelection(delta:-1|1):RichLinkCandidate|null{
    const all=this.filtered;
    if(!all.length)return null;
    if(this.activeCandidateIndex<0)this.activeCandidateIndex=delta>0?0:all.length-1;
    else this.activeCandidateIndex=(this.activeCandidateIndex+delta+all.length)%all.length;
    const picked=all[this.activeCandidateIndex];
    this.pickedHref=picked.href;
    return picked;
  }
  resolveSubmitHref():string{
    const all=this.filtered;
    if(this.activeCandidateIndex>=0&&this.activeCandidateIndex<all.length)return all[this.activeCandidateIndex].href;
    const trimmed=this.queryText.trim();
    const looksDirectDestination=/^(https?:\/\/|mailto:|#|\/|\.\.?\/)|\./i.test(trimmed);
    if(trimmed&&!looksDirectDestination&&all.length&&this.pickedHref===trimmed)return all[0].href;
    return this.pickedHref;
  }
  choose(candidate:RichLinkCandidate):void{this.queryText=candidate.href;this.pickedHref=candidate.href;this.activeCandidateIndex=-1}
  clear():void{this.queryText='';this.pickedHref='';this.activeCandidateIndex=-1}
  private get filtered():readonly RichLinkCandidate[]{
    const query=this.queryText.trim().toLowerCase();
    const matches=this.candidateSet.filter(item=>!query||`${item.title} ${item.path||''} ${item.href}`.toLowerCase().includes(query));
    return [...matches.filter(item=>item.kind==='file'),...matches.filter(item=>item.kind==='web')];
  }
}
