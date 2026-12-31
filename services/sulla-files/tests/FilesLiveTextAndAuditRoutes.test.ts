// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Characterizes the live text routes (LiveTextRoutes + LiveTextCoordinator) and the service audit-event
// spool (AuditEventRoutes) moved out of app.ts, on the real app and a real Postgres.
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import * as Automerge from '@automerge/automerge';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LiveDocument } from '../../../pkg/sulla-desktop/pages/files/editor/liveDocument';
import { LiveDocumentRecoveryStore } from '../../../pkg/sulla-desktop/pages/files/editor/LiveDocumentRecoveryStore';
import type { FilesLiveJoin } from '../../../pkg/sulla-desktop/pages/files/liveTypes';
import type { FilesDataSource } from '../../../pkg/sulla-desktop/pages/files/types';

import { editTextDocument, type TextDocument } from '../src/automergeText.js';
import { databaseUrl, FilesRoutesFixture } from './FilesAppFixture.js';

vi.mock('@aws-sdk/client-s3', () => ({ S3Client:class {}, PutObjectCommand:class {}, GetObjectCommand:class {}, HeadObjectCommand:class {}, DeleteObjectCommand:class {}, ListObjectsV2Command:class {} }));

/** Real live routes/Automerge, with a deliberately severable transport in place of IPC/SSE. */
class ReconnectTransport {
  private disconnect?:()=>void;
  join?:FilesLiveJoin;
  waitingForRelease=false;
  private hold?:Promise<void>;
  private release?:()=>void;

  constructor(private readonly fixture:FilesRoutesFixture) {}

  drop():void { this.disconnect?.() }

  holdNextFrame():void {
    this.hold=new Promise(resolve=>{this.release=resolve;});
  }

  releaseFrame():void { this.release?.() }

  openLive:NonNullable<FilesDataSource['openLive']> = async(fileId,onEvent)=>{
    const path=`/v1/files/${ fileId }/live`;
    const opened=await this.fixture.request(path,'POST',{body:{}});
    expect(opened.status).toBe(200);
    const join:FilesLiveJoin=opened.body;
    this.join=join;
    let down=false;
    this.disconnect=()=>{down=true;onEvent({type:'error',error:'Transport closed'});};
    const peer=`${ path }/${ join.peerId }`;
    return {
      join,
      sync:async(message)=>{
        if(down)throw new Error('Transport closed');
        const reply=await this.fixture.request(`${ peer }/sync`,'POST',{body:{message}});
        if(reply.status!==200)throw new Error(JSON.stringify(reply.body));
        if(reply.body.message&&this.hold){
          const hold=this.hold;
          this.hold=undefined;
          this.waitingForRelease=true;
          await hold;
          this.waitingForRelease=false;
        }
        return reply.body;
      },
      close:async()=>{await this.fixture.request(peer,'DELETE');},
    };
  };
}

describe.skipIf(!databaseUrl)('Files live text and audit-event routes (real app, real Postgres)', () => {
  const fixture = new FilesRoutesFixture();
  beforeAll(() => fixture.start(), 30_000);
  afterAll(() => fixture.stop());

  const openRemoteEditStream = async(fileId:string) => {
    const joined = await fixture.request(`/v1/files/${ fileId }/live`, 'POST', { body: {} });
    expect(joined.status).toBe(200);
    const baseUrl = (fixture as unknown as { baseUrl:string }).baseUrl;
    const url = new URL(`/v1/files/${ fileId }/live/${ joined.body.peerId }/events`, baseUrl);
    const token = fixture.token();
    type RemoteEdit=Extract<import('../src/liveText.js').LiveEvent,{type:'remote-edit'}>;
    const queued:RemoteEdit[] = [];
    const waiters:Array<{resolve:(event:RemoteEdit)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}> = [];
    let responseReady!:()=>void;
    const ready = new Promise<void>(resolve => { responseReady=resolve; });
    let buffer='';
    const stream = httpRequest(url, { headers: { 'x-sulla-files-token':'test-local', authorization:`Bearer ${ token }` } }, response => {
      response.on('data', chunk => {
        buffer += Buffer.from(chunk).toString('utf8');
        let split:number;
        while((split=buffer.indexOf('\n\n'))>=0){
          const frame=buffer.slice(0,split);buffer=buffer.slice(split+2);
          const data=frame.split('\n').filter(line=>line.startsWith('data: ')).map(line=>line.slice(6)).join('\n');
          if(!data)continue;
          try{
            const event=JSON.parse(data);
            responseReady();
            if(event.type==='remote-edit'){
              const waiter=waiters.shift();
              if(waiter){clearTimeout(waiter.timer);waiter.resolve(event);}else queued.push(event);
            }
          }catch{/* Ignore an incomplete or unrelated SSE frame. */}
        }
      });
    });
    stream.end();
    await ready;
    return {
      peerId:joined.body.peerId as string,
      nextRemote:():Promise<RemoteEdit>=>{
        const next=queued.shift();if(next)return Promise.resolve(next);
        return new Promise((resolve,reject)=>{
          const waiter={resolve,reject,timer:setTimeout(()=>{
            const index=waiters.indexOf(waiter);if(index>=0)waiters.splice(index,1);
            reject(new Error('Timed out waiting for a remote-edit event'));
          },5_000)};
          waiters.push(waiter);
        });
      },
      close:async()=>{stream.destroy();await fixture.request(`/v1/files/${ fileId }/live/${ joined.body.peerId }`,'DELETE').catch(()=>undefined);},
    };
  };

  const sync = async(fileId:string, peerId:string, doc:Automerge.Doc<TextDocument>, state:Automerge.SyncState) => {
    for (let round = 0; round < 12; round++) {
      const [nextState, outgoing] = Automerge.generateSyncMessage(doc, state); state = nextState;
      if (!outgoing) break;
      const reply = await fixture.request(`/v1/files/${ fileId }/live/${ peerId }/sync`, 'POST', { body: { message: Buffer.from(outgoing).toString('base64') } });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      if (reply.body.message) [doc, state] = Automerge.receiveSyncMessage(doc, state, Buffer.from(reply.body.message, 'base64'));
    }
    return { doc, state };
  };

  it('opens a live session over UTF-8 text, saves its document and refuses binary content', async() => {
    // risk: data accuracy — the live session must start from the file's current version and persist its document.
    const fileId = await fixture.createFile('live/open.md');
    const file = (await fixture.pool.query('SELECT current_version_id FROM files WHERE id=$1', [fileId])).rows[0];
    const opened = await fixture.request(`/v1/files/${ fileId }/live`, 'POST', { body: {} });
    expect(opened).toMatchObject({ status: 200, body: { editable: true, versionId: file.current_version_id } });
    expect(opened.body.events).toBe(`/v1/files/${ fileId }/live/${ opened.body.peerId }/events`);
    expect((await fixture.pool.query('SELECT 1 FROM file_automerge_docs WHERE file_id=$1', [fileId])).rowCount).toBe(1);
    expect((await fixture.pool.query('SELECT heads FROM file_automerge_versions WHERE version_id=$1', [file.current_version_id])).rowCount).toBe(1);

    const binary = await fixture.request(`/v1/fuse/files?collectionId=${ fixture.collectionId }&path=live/blob.bin`, 'POST', { body: Buffer.from([0xff, 0xfe, 0x00, 0x81]), headers: { 'content-type': 'application/octet-stream' } });
    expect(await fixture.request(`/v1/files/${ binary.body.id }/live`, 'POST', { body: {} })).toMatchObject({ status: 415, body: { error: 'Live editing requires UTF-8 text up to 8 MiB' } });
    expect((await fixture.request(`/v1/files/${ fileId }/live/${ opened.body.peerId }`, 'DELETE')).status).toBe(204);
  });

  it('announces agent and Files-mount edits and restores history while the editor stays open', async() => {
    // risk: data loss — agent/FUSE writes and an open-editor restore must arrive with exact heads.
    const fileId=await fixture.createFile('live/remote-edits.md');
    const initialVersion=(await fixture.pool.query('SELECT current_version_id FROM files WHERE id=$1',[fileId])).rows[0].current_version_id as string;
    const stream=await openRemoteEditStream(fileId);
    try{
      const agent=await fixture.request(`/v1/agent-files/${ fileId }/append`,'POST',{token:fixture.token({agent_id:'remote-agent',job_id:'remote-job'}),body:{text:'\nagent update'}});
      expect(agent.status).toBe(201);
      const agentEvent=await stream.nextRemote();
      expect(agentEvent.writer.kind).toBe('agent');
      expect(agentEvent.headsBefore).not.toEqual(agentEvent.headsAfter);

      const beforeMount=(await fixture.request(`/v1/fuse/files/${ fileId }/content`)).body as string;
      const head=(await fixture.pool.query('SELECT current_version_id FROM files WHERE id=$1',[fileId])).rows[0].current_version_id as string;
      const mountText=`${ beforeMount }\nmount update`;
      const mounted=await fixture.request(`/v1/fuse/files/${ fileId }/content`,'PUT',{body:Buffer.from(mountText),headers:{'content-type':'text/plain','if-match':`"${ head }"`,'x-sulla-source-hash':createHash('sha256').update(beforeMount).digest('hex')}});
      expect(mounted.status).toBe(200);
      const mountEvent=await stream.nextRemote();
      expect(mountEvent.writer.kind).toBe('filesystem');
      expect(mountEvent.headsBefore).not.toEqual(mountEvent.headsAfter);

      const restored=await fixture.request(`/v1/files/${ fileId }/restore`,'POST',{body:{versionId:initialVersion}});
      expect(restored.status).toBe(200);
      // risk: data loss — restoring while the editor is open must update the live lineage, not invalidate it.
      expect((await fixture.request(`/v1/files/${ fileId }/live/${ stream.peerId }`,'DELETE')).status).toBe(204);
      expect((await fixture.request(`/v1/fuse/files/${ fileId }/content`)).body).toBe('body of live/remote-edits.md');
    }finally{await stream.close();}
  });

  it('validates sync messages and only lets the owning principal use a peer', async() => {
    // risk: permissions — a peer id is bound to the principal that joined; others get 404.
    const fileId = await fixture.createFile('live/peer.md');
    const { body: { peerId } } = await fixture.request(`/v1/files/${ fileId }/live`, 'POST', { body: {} });
    expect(await fixture.request(`/v1/files/${ fileId }/live/${ peerId }/sync`, 'POST', { body: { message: 42 } })).toMatchObject({ status: 400, body: { error: 'Invalid sync message' } });
    const other = fixture.token({ job_id: 'job-other-peer' });
    const [, hello] = Automerge.generateSyncMessage(Automerge.init<TextDocument>(), Automerge.initSyncState());
    expect(await fixture.request(`/v1/files/${ fileId }/live/${ peerId }/sync`, 'POST', { body: { message: Buffer.from(hello!).toString('base64') }, token: other })).toMatchObject({ status: 404, body: { error: 'Live peer not found' } });
    expect((await fixture.request(`/v1/files/${ fileId }/live/not-a-peer`, 'DELETE')).status).toBe(404);
    expect((await fixture.request(`/v1/files/${ fileId }/live/${ peerId }`, 'DELETE')).status).toBe(204);
  });

  it('commits a live edit as a new version when the last peer leaves', async() => {
    // risk: data accuracy / irreversible write — a live edit must land exactly once as an audited version.
    const fileId = await fixture.createFile('live/edit.md');
    const before = (await fixture.pool.query('SELECT current_version_id FROM files WHERE id=$1', [fileId])).rows[0].current_version_id;
    const { body: { peerId } } = await fixture.request(`/v1/files/${ fileId }/live`, 'POST', { body: {} });
    let { doc, state } = await sync(fileId, peerId, Automerge.init<TextDocument>(), Automerge.initSyncState());
    expect(doc.text).toBe('body of live/edit.md');
    doc = editTextDocument(doc, 'edited live');
    ({ doc, state } = await sync(fileId, peerId, doc, state));
    expect((await fixture.request(`/v1/files/${ fileId }/live/${ peerId }`, 'DELETE')).status).toBe(204);

    const after = (await fixture.pool.query('SELECT current_version_id FROM files WHERE id=$1', [fileId])).rows[0].current_version_id;
    expect(after).not.toBe(before);
    expect((await fixture.pool.query('SELECT parent_version_id,message FROM file_versions WHERE id=$1', [after])).rows[0]).toEqual({ parent_version_id: before, message: 'Live document edit' });
    expect((await fixture.pool.query("SELECT count(*)::int AS n FROM audit_log WHERE file_id=$1 AND action='live-edit'", [fileId])).rows[0].n).toBe(1);
    const content = await fixture.request(`/v1/fuse/files/${ fileId }/content`);
    expect(content.body).toBe('edited live');
  });

  it('merges stale live edits with a Files-mount replacement, then saves new web and live edits', async() => {
    // risk: data accuracy — concurrent live and FUSE edits must both survive the remote-edit adoption.
    const fileId = await fixture.createFile('live/external.md');
    const text = 'body of live/external.md';
    const url = `/v1/files/${ fileId }`;
    const contentUrl = `/v1/fuse/files/${ fileId }/content`;
    const opened = await fixture.request(`${ url }/live`, 'POST', { body: {} });
    const peer = opened.body.peerId;
    const client = await sync(fileId, peer, Automerge.init<TextDocument>(), Automerge.initSyncState());
    const replacement = await fixture.request(contentUrl, 'PUT', { body: Buffer.from('external'),
      headers: { 'content-type':'text/plain', 'if-match': `"${ opened.body.versionId }"`,
        'x-sulla-source-hash': createHash('sha256').update(text).digest('hex') },
    });
    expect(replacement.status).toBe(200);
    await sync(fileId, peer, editTextDocument(client.doc, 'obsolete edits'), client.state);
    expect((await fixture.request(`${ url }/live/${ peer }`, 'DELETE')).status).toBe(204);
    const merged = await fixture.request(contentUrl);
    expect(merged.body).toContain('external');
    expect(merged.body).toContain('obsolete edits');
    const mergedVersionId = (await fixture.pool.query('SELECT current_version_id FROM files WHERE id=$1', [fileId])).rows[0].current_version_id as string;
    expect(mergedVersionId).not.toBe(replacement.body.versionId);
    const webContent = `${ merged.body } + web`;
    const web = await fixture.request(`${ url }/content`, 'PUT', {
      body: { baseVersionId: mergedVersionId, content: webContent },
    });
    expect(web).toMatchObject({ status:200, body:{ content:webContent } });
    const fresh = await fixture.request(`${ url }/live`, 'POST', { body: {} });
    expect(fresh.status).toBe(200);
    const next = await sync(fileId, fresh.body.peerId, Automerge.init<TextDocument>(), Automerge.initSyncState());
    expect(next.doc.text).toBe(webContent);
    const liveContent = `${ webContent } + live`;
    await sync(fileId, fresh.body.peerId, editTextDocument(next.doc, liveContent), next.state);
    expect((await fixture.request(`${ url }/live/${ fresh.body.peerId }`, 'DELETE')).status).toBe(204);
    expect((await fixture.request(contentUrl)).body).toBe(liveContent);
  });

  it.each([true,false])('reconnects the same desktop client with replacement=%s', async(replace)=>{
    // risk: data loss — an offline client must not replay an obsolete history into replacement bytes;
    // edits from the same root must still resume even when the durable version has advanced.
    const fileId=await fixture.createFile(`live/reconnect-${ replace }.md`);
    const original=`body of live/reconnect-${ replace }.md`;
    const offlineText=`offline ${ original }`;
    const transport=new ReconnectTransport(fixture);
    const store=new LiveDocumentRecoveryStore();
    let status:string|undefined,blocked=false;
    const client=new LiveDocument({openLive:transport.openLive} as FilesDataSource,fileId,()=>{},next=>{status=next;},
      ()=>{},store,undefined,value=>{blocked=value;});
    const contentUrl=`/v1/fuse/files/${ fileId }/content`;
    try{
      await client.start();
      const originalJoin=transport.join!;
      expect(client.ytext.toString()).toBe(original);
      transport.drop();
      if(replace)transport.holdNextFrame();
      expect(blocked).toBe(false);
      client.ytext.insert(0,'offline ');
      expect(client.ytext.toString()).toBe(offlineText);
      const payload=replace?'replacement':`${ original } + online`;
      const write=replace
        ? await fixture.request(contentUrl,'PUT',{body:Buffer.from(payload),headers:{
          'content-type':'text/plain','if-match':`"${ originalJoin.versionId }"`,
          'x-sulla-source-hash':createHash('sha256').update(original).digest('hex'),
        }})
        : await fixture.request(`/v1/files/${ fileId }/content`,'PUT',{
          body:{baseVersionId:originalJoin.versionId,content:payload},
        });
      expect(write.status).toBe(200);
      if(replace){
        await vi.waitFor(()=>expect(transport.waitingForRelease).toBe(true),{timeout:4_000});
        expect(blocked).toBe(true);
        const hydratedSoFar=client.ytext.toString();
        client.ytext.insert(0,'must not edit the unhydrated document');
        client.edit('nor through the programmatic route');
        expect(client.ytext.toString()).toBe(hydratedSoFar);
        expect(store.drafts(fileId)).toEqual([offlineText]);
        transport.releaseFrame();
      }
      const expected=replace?payload:`${ offlineText } + online`;
      await vi.waitFor(()=>{
        expect(transport.join?.peerId).not.toBe(originalJoin.peerId);
        expect(status).toBe('live');
        expect(client.ytext.toString()).toBe(expected);
      },{timeout:4_000});
      expect(transport.join?.versionId).not.toBe(originalJoin.versionId);
      expect(blocked).toBe(false);
      if(replace)expect(store.drafts(fileId)).toEqual([offlineText]);
      else expect(store.drafts(fileId)).toEqual([]);
      await client.close();
      expect((await fixture.request(contentUrl)).body).toBe(expected);
    }finally{transport.releaseFrame();await client.close();}
  },8_000);

  it('refuses an independent document root even from a newly joined peer',async()=>{
    // risk: data accuracy — older clients must not bypass the renderer handshake.
    const fileId=await fixture.createFile('live/independent.md');
    const {body:{peerId}}=await fixture.request(`/v1/files/${ fileId }/live`,'POST',{body:{}});
    const url=`/v1/files/${ fileId }/live/${ peerId }`;
    let stale=Automerge.from<TextDocument>({text:'obsolete'});
    let state=Automerge.initSyncState(),status:number|undefined;
    for(let round=0;round<12;round++){
      const [sent,frame]=Automerge.generateSyncMessage(stale,state);
      state=sent;
      if(!frame)break;
      const reply=await fixture.request(`${ url }/sync`,'POST',{body:{message:Buffer.from(frame).toString('base64')}});
      status=reply.status;
      if(status!==200)break;
      if(reply.body.message)[stale,state]=Automerge.receiveSyncMessage(stale,state,Buffer.from(reply.body.message,'base64'));
    }
    expect(status).toBe(409);
    expect((await fixture.request(url,'DELETE')).status).toBe(204);
    expect((await fixture.request(`/v1/fuse/files/${ fileId }/content`)).body).toBe('body of live/independent.md');
  });

  it('spools service audit events behind the local token', async() => {
    // risk: audit integrity — only the local service may append audit events, and invalid events are refused.
    const event = { subjectKind: 'file', subjectId: 'spec-subject', actor: 'agent-1', action: 'read', result: 'ok' };
    expect((await fixture.request('/v1/system/audit-events', 'POST', { body: event, headers: { 'x-sulla-files-token': 'wrong' } })).status).toBe(401);
    expect((await fixture.request('/v1/system/audit-events', 'POST', { body: { ...event, subjectKind: 'other' } })).status).toBe(400);
    expect(await fixture.request('/v1/system/audit-events', 'POST', { body: event })).toMatchObject({ status: 202, body: { ok: true } });
    const spooled = await fixture.pool.query("SELECT event FROM files_audit_spool WHERE event->>'subjectId'='spec-subject'");
    expect(spooled.rows.map(row => row.event.action)).toEqual(['read']);
  });
});
