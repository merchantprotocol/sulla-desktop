// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
  private retry?:ReturnType<typeof setTimeout>;
  private initialized=false;
  private replacing=false;
  private ready?:()=>void;
  constructor(private source:FilesDataSource,private fileId:string,private text:(value:string)=>void,private status:(value:'live'|'syncing'|'offline')=>void,private presence:(peers:{id:string;name:string;kind:string}[])=>void,private recovery:LiveDocumentRecoveryStore=LiveDocumentRecoveryStore.shared,private recovered:(drafts:readonly string[])=>void=()=>{},
    private editingBlocked:(blocked:boolean)=>void=()=>{}){
    // Preserve disconnected edits when switching editor tabs; reconnect uses the same CRDT history.
    const saved=this.recovery.get(fileId);
    this.bridge=new AutomergeYjsBridge(saved?A.load<TextDoc>(saved):A.init<TextDoc>(),()=>{this.status('syncing');void this.pump();});
    this.initialized=Boolean(saved);
    this.bridge.ytext.observe(()=>{if(this.initialized)this.text(this.bridge.text);});
  }
  /** The editor binds to this Y.Text; it is a view of the Automerge text, never synced itself. */
  get ytext():Y.Text{return this.bridge.ytext}
  get undoManager():Y.UndoManager{return this.bridge.undoManager}
  async start(){
    this.recovered(this.recovery.drafts(this.fileId));
    await this.connect();
    if(!this.initialized)await new Promise<void>((resolve,reject)=>{
      const deadline=setTimeout(()=>{this.ready=undefined;reject(new Error('Live sync timed out'));},5_000);
      this.ready=()=>{clearTimeout(deadline);resolve();};
    });
  }

  private async connect(){
    if(!this.source.openLive)throw new Error('Live editing unavailable');
    const pending:FilesLiveEvent[]=[];
    let connection:FilesLiveConnection | undefined;
    this.status('syncing');
    connection=await this.source.openLive(this.fileId,event=>{
      if(!connection)pending.push(event);
      else if(this.connection===connection)this.event(event);
    });
    if(this.closed){await connection.close();return;}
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
      this.bridge.reset(A.init<TextDoc>());
    }else if(this.initialized){
      this.text(this.bridge.text);
    }
    this.state=A.initSyncState();
    this.connection=connection;
    for(const event of pending){if(this.connection!==connection)break;this.event(event);}
    await this.pump();
  }

  private event(event:FilesLiveEvent){
    if(this.closed)return;
    if(event.type==='presence'){this.presence(event.peers);return;}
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
        this.ready?.();this.ready=undefined;
      }
      void this.pump();
    }catch{this.offline();}
  }

  /** Programmatic edits (slash menu, typing outside the bound editor) go through Yjs so they stay undoable. */
  edit(text:string){if(this.closed||!this.initialized)return;this.bridge.setText(text);}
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
    this.status('offline');
    const old=this.connection;this.connection=undefined;void old?.close().catch(()=>{});
    if(!this.retry)this.retry=setTimeout(()=>{this.retry=undefined;if(!this.closed)void this.connect().catch(()=>this.offline());},1_500);
  }

  async close(){
    if(this.closed)return;
    clearTimeout(this.retry);
    await this.pump();
    const connection=this.connection;
    if(connection)this.recovery.delete(this.fileId);
    else if(this.initialized)this.recovery.set(this.fileId,A.save(this.bridge.doc));
    this.closed=true;clearTimeout(this.retry);this.connection=undefined;
    try{await connection?.close();}finally{this.bridge.destroy();}
  }
}
