/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

export type HtmlHrefKind='hash'|'relative'|'external'|'mailto'|'tel'|'unsupported';

export interface HtmlNavigationSnapshot {
  entries: string[];
  index: number;
}

export class HtmlNavigation {
  private entries:string[]=[];
  private index=-1;

  classify(href:string):HtmlHrefKind {
    const value=href.trim();
    if(value.startsWith('#'))return 'hash';
    if(/^https?:\/\//i.test(value))return 'external';
    if(/^mailto:/i.test(value))return 'mailto';
    if(/^tel:/i.test(value))return 'tel';
    if(!value||/^[a-z][a-z\d+.-]*:/i.test(value)||value.startsWith('//'))return 'unsupported';
    return 'relative';
  }

  resolve(currentPath:string,href:string):string|null {
    const value=href.trim();
    if(this.classify(value)!=='relative')return null;
    const [pathname]=value.split(/[?#]/,1);
    if(!pathname||pathname.startsWith('/')||pathname.includes('\\')||pathname.includes('\0'))return null;
    const parts=currentPath.split('/').filter(Boolean);
    parts.pop();
    for(const part of pathname.split('/')){
      if(!part||part==='.')continue;
      if(part==='..'){if(!parts.length)return null;parts.pop();continue;}
      const decoded=this.decodeSegment(part);
      if(!decoded)return null;
      parts.push(decoded);
    }
    return parts.join('/')||null;
  }

  private decodeSegment(part:string):string|null {
    let decoded:string;
    try{decoded=decodeURIComponent(part);}catch{return null;}
    if(!decoded||decoded==='.'||decoded==='..'||decoded.includes('/')||decoded.includes('\\')||decoded.includes('\0'))return null;
    return decoded;
  }

  push(path:string):void {
    if(this.entries[this.index]===path)return;
    this.entries=this.entries.slice(0,this.index+1);
    this.entries.push(path);this.index=this.entries.length-1;
  }
  back():string|null {if(this.index<=0)return null;return this.entries[--this.index]||null;}
  forward():string|null {if(this.index<0||this.index>=this.entries.length-1)return null;return this.entries[++this.index]||null;}
  peek(direction:'back'|'forward'):string|null {
    if(direction==='back')return this.index>0?(this.entries[this.index-1]||null):null;
    return this.index>=0&&this.index<this.entries.length-1?(this.entries[this.index+1]||null):null;
  }
  snapshot():HtmlNavigationSnapshot {return {entries:[...this.entries],index:this.index};}
  restore(snapshot:HtmlNavigationSnapshot):void {
    this.entries=[...snapshot.entries];
    if(this.entries.length===0||snapshot.index<0){this.index=-1;}
    else{this.index=Math.min(snapshot.index,this.entries.length-1);}
  }
  replaceCurrent(path:string):void {
    if(this.index>=0&&this.index<this.entries.length){this.entries[this.index]=path;return;}
    this.push(path);
  }
  reset(initialPath?:string):void {
    this.entries=[];this.index=-1;
    if(initialPath)this.push(initialPath);
  }
  get current():string|null {return this.index>=0?(this.entries[this.index]??null):null;}
  get canBack():boolean{return this.index>0;}
  get canForward():boolean{return this.index>=0&&this.index<this.entries.length-1;}
}
