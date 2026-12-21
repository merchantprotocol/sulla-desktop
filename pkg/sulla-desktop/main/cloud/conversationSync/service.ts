// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'crypto';
import type { JsonWebKey as NodeJsonWebKey } from 'crypto';
import fs from 'fs';
import path from 'path';
import { app, safeStorage } from 'electron';

import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { ConversationMessagesModel } from '@pkg/agent/database/models/ConversationMessagesModel';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import Logging from '@pkg/utils/logging';
import { cloudRequest } from '../cloudFetch';
import { getCloudPreferences } from '../cloudSettings';
import { getDesktopDeviceId } from '../../deviceIdentity';
import { normalizeMobileContent, persistMobileAttachments, transcriptText } from '../../mobileRelayContent';
import { CloudCallBackoff, CloudTransportError } from './cloudCallBackoff';
import { safeDelta, type EncryptedBody, type LinkPrivacyMode, type SafeDelta } from './privacy';
import { DeltaValidator } from './deltaValidation';

const console = Logging.background;
type Role = 'user' | 'assistant';
type Link = { id:string; remote_conversation_id:string; privacy_mode:LinkPrivacyMode; upload_cursor:number; has_pending_cloud_results?:number | boolean | null };
type CloudResult = { id:string; clientRequestId:string; ciphertext:string; nonce:string; keyVersion:number; messageId:string; responseCiphertext:string; responseNonce:string; responseKeyVersion:number; createdAt:string; completedAt:string };
class LinkRateLimitError extends Error {
  constructor(readonly retryAfterMs:number) { super(`Link rate limited; retry after ${ retryAfterMs }ms`) }
}

type Dispatch = (body:Record<string, any>, reply:(frame:Record<string, unknown>)=>void, respond:(frame:Record<string, unknown>)=>void)=>Promise<void>;

/** Must match the browser (www js/cloud/chat/chat.js). Binds each body to its conversation, role and message id. */
const aad = (conversationId:string, role:Role, messageId:string) => Buffer.from(`sulla-linked-chat-v1|${ conversationId }|${ role }|${ messageId }`, 'utf8');
/** D1 datetime('now') is UTC without a zone. */
const utc = (v:string) => (/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${ v.replace(' ', 'T') }Z`);

export class ConversationSyncServiceImpl {
  private static readonly POLL_INTERVAL_MS = 120_000;
  private timer:ReturnType<typeof setInterval>|null = null;
  private keys = new Map<string, Buffer>();
  // Conversations this Desktop has ever linked. "Link all" only auto-links
  // conversations that are not in here, so an explicit unlink sticks.
  private linked = new Set<string>();
  private dispatcher:Dispatch|null = null;
  private syncing:Promise<void>|null = null;
  private linkRetryAt = 0;
  private linkRetryTimer:ReturnType<typeof setTimeout>|null = null;
  private lastLinkAt = 0;
  private readonly deltaValidator = new DeltaValidator();
  // A broker or network failure is not specific to one chat: stop the pass and
  // back off instead of repeating the call (and a stack trace) for every link.
  private readonly linkBackoff = new CloudCallBackoff('conversation linking', console);
  private readonly resultsBackoff = new CloudCallBackoff('Cloud results pull', console);
  private readonly skippedSummaryByLink = new Map<string, string>();

  start() { if (this.timer) return; this.loadKeys(); this.timer=setInterval(()=>this.syncNow().catch(e=>console.warn('[ConversationSync] sync failed:',e)),ConversationSyncServiceImpl.POLL_INTERVAL_MS); void this.syncNow().catch(() => undefined); }
  stop() { if(this.timer) clearInterval(this.timer); this.timer=null; if(this.linkRetryTimer)clearTimeout(this.linkRetryTimer);this.linkRetryTimer=null;this.skippedSummaryByLink.clear(); }
  setDispatcher(fn:Dispatch) { this.dispatcher=fn; }

  // ── Keys (OS-sealed, never uploaded) ─────────────────────────
  private keyPath() { return path.join(app.getPath('userData'),'cloud-conversation-keys.json'); }
  private loadKeys() {
    if(!safeStorage.isEncryptionAvailable()) return;
    try {
      const file=JSON.parse(fs.readFileSync(this.keyPath(),'utf8')) as { keys?:Record<string,string>; linked?:string[] } & Record<string,unknown>;
      const rows=(file.keys ?? file) as Record<string,unknown>;
      for(const [id,sealed] of Object.entries(rows)) if(typeof sealed==='string') this.keys.set(id,Buffer.from(safeStorage.decryptString(Buffer.from(sealed,'base64')),'base64'));
      for(const id of file.linked ?? []) this.linked.add(id);
    } catch { /* first run or corrupt file: links stay unavailable rather than exposing plaintext */ }
  }
  private saveKeys() {
    if(!safeStorage.isEncryptionAvailable()) throw new Error('OS secure storage is unavailable');
    const keys:Record<string,string>={};
    for(const [id,key] of this.keys) keys[id]=safeStorage.encryptString(key.toString('base64')).toString('base64');
    const file=this.keyPath(), tmp=`${file}.tmp`;
    fs.writeFileSync(tmp,JSON.stringify({ keys, linked:[...this.linked] }),{mode:0o600}); fs.renameSync(tmp,file);
  }
  private ensureKey(conversationId:string) {
    let key=this.keys.get(conversationId);
    if(!key){key=crypto.randomBytes(32);this.keys.set(conversationId,key);this.saveKeys();}
    return key;
  }
  wrapKey(conversationId:string, publicJwk:JsonWebKey) {
    const publicKey=crypto.createPublicKey({key:publicJwk as NodeJsonWebKey,format:'jwk'});
    return crypto.publicEncrypt({key:publicKey,oaepHash:'sha256'},this.ensureKey(conversationId)).toString('base64');
  }
  private encrypt(conversationId:string, role:Role, messageId:string, body:string):EncryptedBody {
    const key=this.ensureKey(conversationId),nonce=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,nonce);
    cipher.setAAD(aad(conversationId,role,messageId));
    const data=Buffer.concat([cipher.update(body,'utf8'),cipher.final(),cipher.getAuthTag()]);
    return {ciphertext:data.toString('base64url'),nonce:nonce.toString('base64url'),keyVersion:1};
  }
  private decryptBytes(conversationId:string, role:Role, messageId:string, body:{ciphertext:string;nonce:string}) {
    const key=this.keys.get(conversationId); if(!key) throw new Error('conversation key unavailable');
    const nonce=Buffer.from(body.nonce,'base64url'),raw=Buffer.from(body.ciphertext,'base64url'),tag=raw.subarray(raw.length-16),data=raw.subarray(0,-16);
    const dec=crypto.createDecipheriv('aes-256-gcm',key,nonce);dec.setAAD(aad(conversationId,role,messageId));dec.setAuthTag(tag);
    return Buffer.concat([dec.update(data),dec.final()]);
  }
  private decrypt(conversationId:string, role:Role, messageId:string, body:{ciphertext:string;nonce:string}) { return this.decryptBytes(conversationId,role,messageId,body).toString('utf8'); }

  /** cloudRequest, with any failure before Cloud answered marked as a transport failure. */
  private async transport(method:string, path:string, options?:Parameters<typeof cloudRequest>[2]):Promise<Response> {
    try { return await cloudRequest(method,path,options); } catch(err) { throw new CloudTransportError(err); }
  }

  private async messageExists(id:string) {
    return !!(await postgresClient.queryOne('SELECT 1 FROM conversation_messages WHERE id = $1 LIMIT 1',[id]));
  }

  // ── Frames the relay pushes for this Desktop (ciphertext only) ──
  async handleServerFrame(frame:any) {
    if(!frame||typeof frame.conversationId!=='string'||typeof frame.linkId!=='string') return;
    const prefs=await getCloudPreferences();
    if(frame.kind==='linked_chat_sync') { void this.syncNow().catch(() => undefined); return; }
    // A linked reply runs the local agent, so it needs the same remote-access
    // consent as a paired browser command.
    if(frame.kind!=='linked_chat_reply'||typeof frame.replyId!=='string'||typeof frame.clientRequestId!=='string') return;
    const fail=()=>cloudRequest('POST',`/cloud-chat-links/${encodeURIComponent(frame.linkId)}/replies/${encodeURIComponent(frame.replyId)}/fail`).catch(() => undefined);
    if(!this.dispatcher||!prefs.remoteAccess){ await fail(); return; }
    // The AAD binds the body to clientRequestId; refusing a known id stops replays.
    if(await this.messageExists(frame.clientRequestId)) return;
    let content:string, dispatchContent:unknown, parts:unknown = undefined;
    try {
      const plaintext=this.decrypt(frame.conversationId,'user',frame.clientRequestId,frame);
      let envelope:any=null; try { envelope=JSON.parse(plaintext); } catch { /* legacy text */ }
      if(envelope?.v===1&&Array.isArray(envelope.attachments)) {
        const hydrated:any[]=[];
        for(const ref of envelope.attachments.slice(0,6)) {
          const response=await cloudRequest('GET',`/cloud-chat-links/${encodeURIComponent(frame.linkId)}/attachments/${encodeURIComponent(ref.id)}`);if(!response.ok)throw new Error('attachment unavailable');
          const remote=(await response.json() as any).data?.attachment;if(!remote?.ciphertext)throw new Error('attachment unavailable');
          const data=this.decryptBytes(frame.conversationId,'user',ref.id,remote).toString('base64');
          hydrated.push({type:ref.kind==='image'?'image':'document',source:{type:'base64',media_type:ref.mimeType,data},...(ref.kind==='document'?{title:ref.name}:{})});
        }
        const turn=normalizeMobileContent([...(envelope.text?[{type:'text',text:envelope.text}]:[]),...hydrated]);
        const saved=await persistMobileAttachments(path.join(app.getPath('userData'),'chat-attachments','cloud'),frame.conversationId,frame.clientRequestId,turn.files);
        content=transcriptText(turn); dispatchContent=[...(envelope.text?[{type:'text',text:envelope.text}]:[]),...hydrated];
        parts=envelope.attachments.map((a:any,i:number)=>({id:a.id||`${frame.clientRequestId}-${i}`,name:a.name||turn.files[i]?.name||'attachment',size:a.size||0,kind:a.kind==='image'?'image':'file',source:saved[i]}));
      } else { content=plaintext; dispatchContent=content; }
    }
    catch { console.warn('[ConversationSync] rejected a linked reply that does not decrypt'); await fail(); return; }
    await ConversationMessagesModel.append({id:frame.clientRequestId,conversation_id:frame.conversationId,role:'user',content,parts,source:'cloud-linked',routed_to:'desktop'});
    let settled=false;
    const complete=async(result:Record<string,unknown>)=>{
      if(settled) return;
      if(result.type==='error'||result.type==='stopped'){ settled=true; await fail(); return; }
      if(result.type!=='done'||typeof result.content!=='string'||!result.content) return;
      settled=true;
      const messageId=typeof result.id==='string'&&result.id?result.id:crypto.randomUUID();
      // Upload the real turns first so the browser sees them when the reply completes.
      await this.syncNow().catch(() => undefined);
      await cloudRequest('POST',`/cloud-chat-links/${encodeURIComponent(frame.linkId)}/replies/${encodeURIComponent(frame.replyId)}/complete`,{headers:{'Content-Type':'application/json'},body:JSON.stringify({messageId,...this.encrypt(frame.conversationId,'assistant',messageId,result.content)})});
    };
    const onFrame=(f:Record<string,unknown>)=>{ void complete(f).catch(err=>console.warn('[ConversationSync] completion failed:',err)); };
    const selection=frame.selection&&typeof frame.selection==='object'?{
      ...(typeof frame.selection.providerId==='string'?{providerId:frame.selection.providerId}:{}),
      ...(typeof frame.selection.modelId==='string'?{modelId:frame.selection.modelId}:{}),
      ...(typeof frame.selection.agentId==='string'?{agentId:frame.selection.agentId}:{}),
    }:{};
    await this.dispatcher({type:'chat',conversationId:frame.conversationId,userMessageId:frame.clientRequestId,messages:[{role:'user',content:dispatchContent}],...selection},onFrame,onFrame);
  }

  // ── Links ────────────────────────────────────────────────────
  async link(conversationId:string,title:string,privacyMode:LinkPrivacyMode){
    if(privacyMode==='encrypted_bodies')this.ensureKey(conversationId);
    const deviceId=await getDesktopDeviceId();
    // Keep automatic history enrollment below the Cloud rate limit. Calls are
    // serialized by syncNow/linkConversations; this gap prevents boot bursts.
    const spacing = Math.max(0, 250 - (Date.now() - this.lastLinkAt));
    if(spacing)await new Promise(resolve=>setTimeout(resolve,spacing));
    const r=await this.transport('POST','/cloud-chat-links',{headers:{'Content-Type':'application/json'},body:JSON.stringify({deviceId,remoteConversationId:conversationId,title,privacyMode})});
    this.lastLinkAt=Date.now();
    if(r.status===429){
      const raw=r.headers.get('retry-after');
      const seconds=raw&&/^\d+(?:\.\d+)?$/.test(raw)?Number(raw)*1000:NaN;
      const date=raw&&!Number.isFinite(seconds)?Date.parse(raw)-Date.now():NaN;
      throw new LinkRateLimitError(Math.max(1_000,Math.min(5*60_000,Number.isFinite(seconds)?seconds:Number.isFinite(date)?date:30_000)));
    }
    if(!r.ok)throw new Error(`Link failed (${r.status})`);
    if(!this.linked.has(conversationId)){this.linked.add(conversationId);try{this.saveKeys()}catch{/* OS storage unavailable: encrypted links already failed above */}}
    void this.syncNow().catch(() => undefined);
    return r.json();
  }
  async getLink(conversationId:string) {
    const r=await cloudRequest('GET','/cloud-chat-links');if(!r.ok)return null;
    const payload=await r.json() as any;
    return ((payload.data?.conversations??[]) as Link[]).find(link=>link.remote_conversation_id===conversationId)??null;
  }
  /** Explicit "Link all conversations": links every chat, including previously unlinked ones. */
  async linkAll() { await this.linkConversations(false); }
  private async linkConversations(onlyNew:boolean,limit=onlyNew?50:2000):Promise<boolean> {
    const conversations=await ConversationHistoryModel.getRecent(limit,'chat');
    let complete=true;
    for(const conversation of conversations) {
      if(onlyNew&&this.linked.has(conversation.id)) continue;
      if(Date.now()<this.linkRetryAt||!this.linkBackoff.canAttempt())return false;
      try {
        await this.link(conversation.id,conversation.title||'New conversation','encrypted_bodies');
        this.linkBackoff.succeeded();
      } catch(err) {
        complete=false;
        if(err instanceof CloudTransportError){ this.linkBackoff.failed(err.code); return false; }
        console.warn(`[ConversationSync] could not link ${conversation.id}: ${err instanceof Error?err.message:String(err)}`);
        if(err instanceof LinkRateLimitError){
          this.linkRetryAt=Date.now()+err.retryAfterMs;
          if(this.linkRetryTimer)clearTimeout(this.linkRetryTimer);
          this.linkRetryTimer=setTimeout(()=>{this.linkRetryTimer=null;void this.syncNow().catch(e=>console.warn('[ConversationSync] rate-limit retry failed:',e))},err.retryAfterMs);
          this.linkRetryTimer.unref();
          return false;
        }
      }
    }
    return complete;
  }
  /** Profile › Conversations off with "delete the Cloud copy": unlink every chat and drop its Cloud copy. */
  async deleteAllCloudCopies(){
    const r=await cloudRequest('GET','/cloud-chat-links?includeCounts=0');if(!r.ok)throw new Error(`Listing linked chats failed (${r.status})`);
    const payload=await r.json() as any;
    for(const link of (payload.data?.conversations??[]) as Link[]){await this.unlink(link.id,true);this.linked.delete(link.remote_conversation_id)}
    this.historyLinked=false;
    this.skippedSummaryByLink.clear();
    try{this.saveKeys()}catch{/* OS storage unavailable; links are already gone in Cloud */}
  }
  async unlink(linkId:string,deleteCloudCopy=false){const r=await cloudRequest('DELETE',`/cloud-chat-links/${encodeURIComponent(linkId)}?deleteCloudCopy=${deleteCloudCopy}`);if(!r.ok)throw new Error(`Unlink failed (${r.status})`);this.skippedSummaryByLink.delete(linkId);}

  // ── Sync ─────────────────────────────────────────────────────
  private historyLinked=false;
  syncNow():Promise<void> {
    if(!this.syncing) this.syncing=this.runSync().finally(()=>{this.syncing=null});
    return this.syncing;
  }
  private async runSync(){
    { const prefs=await getCloudPreferences(); if(!prefs.enabled||!prefs.conversations)return; }
    // Profile › Conversations links every chat: the first pass after start
    // covers the whole history, later passes only pick up new chats.
    this.historyLinked=await this.linkConversations(true,this.historyLinked?50:2000);
    const r=await cloudRequest('GET','/cloud-chat-links?includeCounts=0');if(!r.ok)return;
    const payload=await r.json() as any;
    const activeLinkIds=new Set<string>();
    for(const link of (payload.data?.conversations??[]) as Link[]){
      activeLinkIds.add(link.id);
      const conv=link.remote_conversation_id;
      const shouldPullCloudResults = link.has_pending_cloud_results !== 0 && link.has_pending_cloud_results !== false;
      if(link.privacy_mode==='encrypted_bodies'&&shouldPullCloudResults&&this.resultsBackoff.canAttempt()) await this.pullCloudResults(link).catch(err=>{
        if(err instanceof CloudTransportError) this.resultsBackoff.failed(err.code);
        else console.warn(`[ConversationSync] cloud results failed for ${link.id}: ${err instanceof Error?err.message:String(err)}`);
      });
      let before:string|number|undefined;const pending:any[]=[];
      do{const rows=await ConversationMessagesModel.list(conv,{limit:250,beforeSeq:before,includeDeleted:true});pending.unshift(...rows.filter(m=>Number(m.seq)>Number(link.upload_cursor)));before=rows.length===250&&Number(rows[0].seq)>Number(link.upload_cursor)?rows[0].seq:undefined}while(before);
      const skippedByReason=new Map<string, number>();
      let pushAborted=false;
      for(let i=0;i<pending.length;i+=100){
        const built=await Promise.all(pending.slice(i,i+100).map(m=>safeDelta(m,link.privacy_mode,async body=>this.encrypt(conv,m.role,m.id,body))));
        const prepared=this.deltaValidator.prepare(built.filter((item):item is SafeDelta=>item!==null));
        for(const skip of prepared.skipped){
          skippedByReason.set(skip.reason,(skippedByReason.get(skip.reason)??0)+1);
        }
        if(!prepared.items.length)continue;
        if(!await this.pushDeltas(link,prepared.items)){pushAborted=true;break;}
      }
      if(skippedByReason.size>0){
        const entries=[...skippedByReason.entries()].sort(([a],[b])=>a.localeCompare(b));
        const total=entries.reduce((sum,[,count])=>sum+count,0);
        const summary=entries.map(([reason,count])=>`${reason}=${count}`).join(', ');
        const signature=`${total}:${summary}`;
        if(this.skippedSummaryByLink.get(link.id)!==signature){
          this.skippedSummaryByLink.set(link.id,signature);
          console.warn(`[ConversationSync] skipped ${total} message(s) for ${link.id} (${summary})`);
        }
      } else if(!pushAborted){
        this.skippedSummaryByLink.delete(link.id);
      }
    }
    for(const trackedLinkId of this.skippedSummaryByLink.keys()){
      if(!activeLinkIds.has(trackedLinkId))this.skippedSummaryByLink.delete(trackedLinkId);
    }
  }
  /**
   * Sends one batch. Cloud rejects a batch when any item fails, and names the
   * failing item by index. That item is dropped and the rest resent, so one bad
   * message never stops the chat. Returns false when the chat should retry later.
   */
  private async pushDeltas(link:Link,items:SafeDelta[]):Promise<boolean>{
    let batch=items;
    while(batch.length){
      const pushed=await cloudRequest('POST',`/cloud-chat-links/${encodeURIComponent(link.id)}/deltas`,{headers:{'Content-Type':'application/json'},body:JSON.stringify({items:batch})});
      if(pushed.ok)return true;
      const rejection=await pushed.json().catch(()=>null) as {error?:unknown;index?:unknown}|null;
      const code=typeof rejection?.error==='string'?rejection.error:undefined;
      console.warn(`[ConversationSync] delta rejected (${pushed.status}${code?`: ${code}`:''})`);
      const at=typeof rejection?.index==='number'?rejection.index:-1;
      if(pushed.status!==400||!Number.isInteger(at)||at<0||at>=batch.length)return false;
      console.warn(`[ConversationSync] skipped message ${batch[at].id} (${code??'rejected_by_cloud'})`);
      batch=batch.filter((_,j)=>j!==at);
    }
    return true;
  }
  /** Append confirmed Cloud-fallback turns that ran while this Desktop was offline, then ack them. */
  private async pullCloudResults(link:Link) {
    const conv=link.remote_conversation_id;
    if(!this.keys.has(conv)) return;
    const r=await this.transport('GET',`/cloud-chat-links/${encodeURIComponent(link.id)}/cloud-results`);
    this.resultsBackoff.succeeded();
    if(!r.ok)return;
    const results=((await r.json() as any).data?.results??[]) as CloudResult[];
    for(const x of results){
      let user:string,assistant:string,userParts:unknown=undefined;
      try {
        user=this.decrypt(conv,'user',x.clientRequestId,x);
        assistant=this.decrypt(conv,'assistant',x.messageId,{ciphertext:x.responseCiphertext,nonce:x.responseNonce});
        let envelope:any=null;try{envelope=JSON.parse(user)}catch{/* legacy text */}
        if(envelope?.v===1&&Array.isArray(envelope.attachments)){
          user=typeof envelope.text==='string'?envelope.text:'';
          userParts=envelope.attachments.map((a:any,i:number)=>({id:typeof a?.id==='string'?a.id:`${x.clientRequestId}-${i}`,name:typeof a?.name==='string'?a.name:'attachment',size:typeof a?.size==='number'?a.size:0,kind:a?.kind==='image'?'image':'file'}));
        }
      } catch { console.warn(`[ConversationSync] skipped a Cloud result that does not decrypt (${x.id})`); continue; }
      await ConversationMessagesModel.appendMany([
        {id:x.clientRequestId,conversation_id:conv,role:'user',content:user,parts:userParts,source:'cloud-linked',routed_to:'cloud',created_at:utc(x.createdAt)},
        {id:x.messageId,conversation_id:conv,role:'assistant',content:assistant,source:'cloud-fallback',routed_to:'cloud',created_at:utc(x.completedAt||x.createdAt)},
      ]);
      await this.transport('POST',`/cloud-chat-links/${encodeURIComponent(link.id)}/cloud-results/${encodeURIComponent(x.id)}/ack`);
    }
  }
}
export const ConversationSyncService=new ConversationSyncServiceImpl();
