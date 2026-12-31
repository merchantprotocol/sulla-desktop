// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type FilesLiveEvent = {type:'sync';message:string} | {type:'presence';peers:{id:string;name:string;kind:string}[]} | {type:'remote-edit';writer:{name:string;kind:string};headsBefore:string[];headsAfter:string[]} | {type:'error';error:string};
export type FilesLiveJoin = {peerId:string;editable:boolean;versionId:string;lineage?:string};
export interface FilesLiveConnection { join:FilesLiveJoin; sync(message:string):Promise<{message:string|null}>; close():Promise<void> }
