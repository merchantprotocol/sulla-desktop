// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesItem } from '../../../types';
import type { RichLinkCandidate } from './RichLinkPopoverModel';

/** Creates safe, collection-relative markdown targets for the Files-first link picker. */
export class RichFileLinkCandidateFactory {
  create(currentPath:string,files:readonly FilesItem[]):RichLinkCandidate[]{
    return files
      .filter(file=>!file.deletedAt&&file.path!==currentPath)
      .map(file=>({kind:'file' as const,title:this.fileName(file.path),path:file.path,href:this.relativeTarget(currentPath,file.path)}))
      .sort((left,right)=>left.title.localeCompare(right.title));
  }

  private fileName(path:string):string{
    const name=path.split('/').at(-1)||path;
    try{return decodeURIComponent(name)}catch{return name}
  }

  private relativeTarget(currentPath:string,targetPath:string):string{
    const current=currentPath.split('/').filter(Boolean);
    current.pop();
    const target=targetPath.split('/').filter(Boolean);
    let common=0;
    while(common<current.length&&common<target.length&&current[common]===target[common])common+=1;
    const relative=[...current.slice(common).map(()=> '..'),...target.slice(common)];
    return relative.map(segment=>segment==='..'?segment:encodeURIComponent(segment)).join('/')||'.';
  }
}
