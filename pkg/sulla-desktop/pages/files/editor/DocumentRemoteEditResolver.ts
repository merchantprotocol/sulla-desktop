// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface DocumentRemoteEdit {
  writer:{name:string;kind:string};
  before:string;
  after:string;
}

export interface DocumentRemoteEditResolution {
  content:string;
  preservedDraft?:string;
}

/** Rebases local editor text against an external Files head and prepares the banner actions. */
export class DocumentRemoteEditResolver {
  diff(before:string,after:string):{removed:string;inserted:string} {
    const change=this.changeRange(before,after);
    return{removed:before.slice(change.from,change.to),inserted:change.insert};
  }

  keepMine(update:DocumentRemoteEdit,local:string):string|null {
    return this.rebase(update.after,update.before,local);
  }

  useSullaVersion(update:DocumentRemoteEdit,local:string):DocumentRemoteEditResolution {
    const rebased=this.rebase(update.before,update.after,local);
    return rebased===null?{content:update.after,preservedDraft:local}:{content:rebased};
  }

  rebase(sent:string,merged:string,local:string):string|null {
    if(local===sent)return merged;
    const theirs=this.changeRange(sent,merged),mine=this.changeRange(sent,local);
    if(theirs.to<=mine.from)return local.slice(0,theirs.from)+theirs.insert+local.slice(theirs.to);
    if(theirs.from>=mine.to){const shift=mine.insert.length-(mine.to-mine.from);return local.slice(0,theirs.from+shift)+theirs.insert+local.slice(theirs.to+shift)}
    return null;
  }

  private changeRange(from:string,to:string):{from:number;to:number;insert:string} {
    let start=0;
    while(start<from.length&&start<to.length&&from[start]===to[start])start++;
    let end=0;
    while(end<from.length-start&&end<to.length-start&&from[from.length-1-end]===to[to.length-1-end])end++;
    return{from:start,to:from.length-end,insert:to.slice(start,to.length-end)};
  }
}
