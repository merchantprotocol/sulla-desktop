// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The base64 entry initializes WASM in JS; no renderer wasm-loader/fetch URL is required.
import * as A from '@automerge/automerge';
import type * as Y from 'yjs';
import type { FilesDataSource } from '../types';
import type { FilesLiveConnection, FilesLiveEvent } from '../liveTypes';
import { AutomergeYjsBridge, type TextDoc } from './automergeYjsBridge';
import { LiveDocumentRecoveryStore } from './LiveDocumentRecoveryStore';

export class LiveDocument {
  private static encode(bytes:Uint8Array):string{let value='';for(const byte of bytes)value+=String.fromCharCode(byte);return btoa(value);}
  private static decode(value:string):Uint8Array{return Uint8Array.from(atob(value),char=>char.charCodeAt(0));}
  private bridge:AutomergeYjsBridge;
  private state=A.initSyncState();
  private connection?:FilesLiveConnection;
  private flight?:{connection:FilesLiveConnection; done:Promise<void>};
  private closed=false;
  private closing=false;
  private closePromise?:Promise<void>;
  private retry?:ReturnType<typeof setTimeout>;
  private initialized=false;
  private readonly recoveredFromStore:boolean;
  private replacing=false;
  private ready?:()=>void;
  private readyDeadline?:ReturnType<typeof setTimeout>;
  private readonly pendingRemoteEdits:Extract<FilesLiveEvent,{type:'remote-edit'}>[]=[];
  private static readonly maxPendingRemoteEdits=64;
  constructor(private source:FilesDataSource,private fileId:string,private text:(value:string)=>void,private status:(value:'live'|'syncing'|'offline')=>void,private presence:(peers:{id:string;name:string;kind:string}[])=>void,private recovery:LiveDocumentRecoveryStore=LiveDocumentRecoveryStore.shared,private recovered:(drafts:readonly string[])=>void=()=>{},
    private editingBlocked:(blocked:boolean)=>void=()=>{},private remoteEdit:(change:{writer:{name:string;kind:string};before:string;after:string})=>void=()=>{}){
    // Preserve disconnected edits when switching editor tabs; reconnect uses the same CRDT history.
    const saved=this.recovery.get(fileId);
    this.recoveredFromStore=Boolean(saved);
    this.bridge=new AutomergeYjsBridge(saved?A.load<TextDoc>(saved):A.init<TextDoc>(),()=>{this.status('syncing');void this.pump();});
    this.initialized=Boolean(saved);
    this.bridge.ytext.observe(()=>{if(this.initialized)this.text(this.bridge.text);});
  }
  /** The editor binds to this Y.Text; it is a view of the Automerge text, never synced itself. */
  get ytext():Y.Text{return this.bridge.ytext}
  get undoManager():Y.UndoManager{return this.bridge.undoManager}
  get isInitialized():boolean{return this.initialized}
  get isClosed():boolean{return this.closed||this.closing}
  get hasRecoveredHistory():boolean{return this.recoveredFromStore}
  async start(){
    if(this.closed||this.closing)return;
    this.recovered(this.recovery.drafts(this.fileId));
    await this.connect();
    if(this.closed||this.closing||this.initialized)return;
    await new Promise<void>((resolve,reject)=>{
      if(this.closed||this.closing||this.initialized){resolve();return;}
      this.readyDeadline=setTimeout(()=>{
        this.readyDeadline=undefined;
        this.ready=undefined;
        if(this.closed||this.closing){resolve();return;}
        reject(new Error('Live sync timed out'));
      },5_000);
      this.ready=()=>{
        if(this.readyDeadline!==undefined){clearTimeout(this.readyDeadline);this.readyDeadline=undefined;}
        this.ready=undefined;
        resolve();
      };
    });
  }

  private clearReadyWait(resolveWait:boolean):void{
    if(this.readyDeadline!==undefined){
      clearTimeout(this.readyDeadline);
      this.readyDeadline=undefined;
    }
    const ready=this.ready;
    this.ready=undefined;
    if(resolveWait)ready?.();
  }

  private async connect(){
    if(this.closed||this.closing)return;
    if(!this.source.openLive)throw new Error('Live editing unavailable');
    const pending:FilesLiveEvent[]=[];
    let connection:FilesLiveConnection | undefined;
    this.status('syncing');
    connection=await this.source.openLive(this.fileId,event=>{
      if(!connection)pending.push(event);
      else if(this.connection===connection)this.event(event);
    });
    if(this.closed||this.closing){await connection.close();return;}
    // Check before processing a server frame or generating one. Version IDs advance on
    // ordinary writes; the initial change hash instead survives persistence and restart.
    const root=A.getHistory(this.bridge.doc)[0]?.change.hash;
    if(root&&root!==connection.join.lineage){
      this.replacing=true;
      this.bridge.blockEditing(true);
      this.editingBlocked(true);
      this.recovery.quarantine(this.fileId,this.bridge.text);
      this.recovered(this.recovery.drafts(this.fileId));
      this.initialized=false;
      this.pendingRemoteEdits.length=0;
      this.bridge.reset(A.init<TextDoc>());
    }else if(this.initialized){
      this.text(this.bridge.text);
    }
    this.state=A.initSyncState();
    this.connection=connection;
    for(const event of pending){if(this.connection!==connection||this.closed||this.closing)break;this.event(event);}
    if(this.closed||this.closing)return;
    await this.pump();
  }

  private event(event:FilesLiveEvent){
    if(this.closed)return;
    if(event.type==='presence'){this.presence(event.peers);return;}
    if(event.type==='remote-edit'){this.queueRemoteEdit(event);this.deliverRemoteEdits();return;}
    if(event.type==='error'){this.offline();return;}
    try{
      this.bridge.receive(doc=>{
        const [next,state]=A.receiveSyncMessage(doc,this.state,LiveDocument.decode(event.message));
        this.state=state;return next;
      });
      if(!this.initialized&&typeof this.bridge.doc.text==='string'){
        this.initialized=true;this.text(this.bridge.text);
        if(this.replacing){
          this.replacing=false;
          this.bridge.blockEditing(false);
          this.editingBlocked(false);
        }
        this.clearReadyWait(true);
      }
      this.deliverRemoteEdits();
      void this.pump();
    }catch{this.offline();}
  }

  private deliverRemoteEdits():void{
    for(let index=0;index<this.pendingRemoteEdits.length;){
      const event=this.pendingRemoteEdits[index];
      if(!A.hasHeads(this.bridge.doc,event.headsAfter)){index+=1;continue;}
      try{
        const patches=A.diff(this.bridge.doc,event.headsBefore,event.headsAfter);
        if(!patches.some(patch=>patch.path[0]==='text')){
          this.pendingRemoteEdits.splice(index,1);
          continue;
        }
        const before=A.view(this.bridge.doc,event.headsBefore).text;
        const after=A.view(this.bridge.doc,event.headsAfter).text;
        this.remoteEdit({writer:event.writer,before,after});
      }catch{/* A stale head pair cannot describe this local lineage. */}
      this.pendingRemoteEdits.splice(index,1);
    }
  }

  private queueRemoteEdit(event:Extract<FilesLiveEvent,{type:'remote-edit'}>):void{
    const previous=this.pendingRemoteEdits.at(-1);
    if(previous&&previous.headsAfter.length===event.headsBefore.length&&previous.headsAfter.every(head=>event.headsBefore.includes(head))){
      this.pendingRemoteEdits[this.pendingRemoteEdits.length-1]={...event,headsBefore:previous.headsBefore};
      return;
    }
    if(this.pendingRemoteEdits.length>=LiveDocument.maxPendingRemoteEdits)this.pendingRemoteEdits.shift();
    this.pendingRemoteEdits.push(event);
  }

  /** Programmatic edits (slash menu, typing outside the bound editor) go through Yjs so they stay undoable. */
  edit(text:string){if(this.closed||this.closing||!this.initialized)return;this.bridge.setText(text);}
  private pump():Promise<void>{
    const connection=this.connection;
    if(!connection||this.closed)return Promise.resolve();
    if(this.flight?.connection===connection)return this.flight.done;
    const done=Promise.resolve().then(()=>this.send(connection));
    this.flight={connection,done};
    return done;
  }

  private async send(connection:FilesLiveConnection){
    try{
      while(this.connection===connection&&!this.closed){
        const [state,message]=A.generateSyncMessage(this.bridge.doc,this.state);
        this.state=state;
        if(!message){if(this.initialized)this.status('live');break;}
        const reply=await connection.sync(LiveDocument.encode(message));
        if(this.connection===connection&&reply.message)this.event({type:'sync',message:reply.message});
      }
    }catch{if(this.connection===connection)this.offline();}
    finally{if(this.flight?.connection===connection)this.flight=undefined;}
  }

  private offline(){
    if(this.closed)return;
    const old=this.connection;this.connection=undefined;void old?.close().catch(()=>{});
    if(this.closing)return;
    this.status('offline');
    if(!this.retry)this.retry=setTimeout(()=>{this.retry=undefined;if(!this.closed&&!this.closing)void this.connect().catch(()=>this.offline());},1_500);
  }

  async close():Promise<void>{
    if(this.closePromise)return this.closePromise;
    this.closePromise=this.performClose();
    return this.closePromise;
  }

  private async performClose():Promise<void>{
    this.closing=true;
    this.pendingRemoteEdits.length=0;
    clearTimeout(this.retry);
    this.retry=undefined;
    // Cancel pending ready deadline immediately before any async work.
    this.clearReadyWait(true);
    // Skip pump() when not yet initialized (or disconnected) so a hanging sync never stalls navigation.
    if(this.initialized&&this.connection){
      await this.pump();
    }
    const connection=this.connection;
    if(connection&&this.initialized)this.recovery.delete(this.fileId);
    else if(!connection&&this.initialized)this.recovery.set(this.fileId,A.save(this.bridge.doc));
    this.closed=true;
    clearTimeout(this.retry);
    this.retry=undefined;
    this.connection=undefined;
    try{await connection?.close();}finally{this.bridge.destroy();}
  }
}
