// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CloudLiveEventsClient } from '../liveEventsClient';

// The client's module-level singleton pulls in Electron through sullaCloudAuth; the spec only needs the class.
vi.mock('../../sullaCloudAuth', () => ({ getCurrentAccessToken: vi.fn(), getCurrentUserId: vi.fn(), isCloudSignedIn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../cloudEndpoints', () => ({ CLOUD_RELAY_BASE: 'wss://relay.test' }));

class SocketFake {
  listeners=new Map<string,(event:any)=>void>(); closed=0; sent:string[]=[]; readyState=0;
  addEventListener(type:string,listener:(event:any)=>void){this.listeners.set(type,listener)}
  send(value:string){this.sent.push(value)} close(){this.closed++;this.readyState=3}
  emit(type:string,event:any={}){if(type==='open')this.readyState=1;this.listeners.get(type)?.(event)}
}

const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));

describe('CloudLiveEventsClient',()=>{
  it('dispatches Cloud topic events, ignores handshake frames, and reconnects with backoff',async()=>{
    const sockets:SocketFake[]=[];const dispatch=vi.fn();const timers:Array<()=>void>=[];
    const client=new CloudLiveEventsClient({token:async()=> 'access',userId:async()=> 'u1',signedIn:async()=>true,socket:()=>{const s=new SocketFake();sockets.push(s);return s},dispatch,random:()=>0,setTimeout:(fn)=>{timers.push(fn);return 1 as any},clearTimeout:vi.fn(),setInterval:()=>2 as any,clearInterval:vi.fn()});
    const connected=vi.fn();client.onConnected(connected);
    client.start();await flush();
    expect(sockets[0]).toBeDefined();
    sockets[0].emit('open');expect(connected).toHaveBeenCalledTimes(1);
    sockets[0].emit('message',{data:JSON.stringify({type:'connected'})});
    sockets[0].emit('message',{data:JSON.stringify({type:'event',topic:'files',id:'collection'})});
    expect(dispatch).toHaveBeenCalledWith({type:'event',topic:'files',id:'collection'});
    sockets[0].emit('close');expect(timers).toHaveLength(1);timers[0]();await flush();expect(sockets).toHaveLength(2);
    sockets[1].emit('open');expect(connected).toHaveBeenCalledTimes(2);
    client.stop();expect(sockets[1].closed).toBe(1);
  });
  it('notifies a listener immediately when it subscribes to an already-open socket',async()=>{
    const socket=new SocketFake();const client=new CloudLiveEventsClient({token:async()=> 'access',userId:async()=> 'u1',signedIn:async()=>true,socket:()=>socket,dispatch:vi.fn(),setInterval:()=>1 as any,clearInterval:vi.fn(),clearTimeout:vi.fn()});
    client.start();await flush();socket.emit('open');
    const connected=vi.fn();client.onConnected(connected);
    expect(connected).toHaveBeenCalledTimes(1);
    client.stop();
  });
  it('never opens a socket without a session token, says so once, and reports connected/reconnected when it does open',async()=>{ // risk: silent loss of agent-dms wake (the vault-held session gives this process no token)
    const sockets:SocketFake[]=[];const timers:Array<()=>void>=[];const lines:string[]=[];let token='';
    const client=new CloudLiveEventsClient({token:async()=>token,userId:async()=> 'u1',signedIn:async()=>true,socket:()=>{const s=new SocketFake();sockets.push(s);return s},dispatch:vi.fn(),random:()=>0,setTimeout:(fn)=>{timers.push(fn);return 1 as any},clearTimeout:vi.fn(),setInterval:()=>2 as any,clearInterval:vi.fn(),logger:{log:(line:string)=>{lines.push(line)}}});
    client.start();await flush();timers.shift()!();await flush();
    expect(sockets).toHaveLength(0);expect(client.isConnected()).toBe(false);
    expect(lines.filter(line=>line.includes('Live events not connected: no Cloud session token'))).toHaveLength(1);
    token='access';timers.shift()!();await flush();sockets[0].emit('open');
    expect(client.isConnected()).toBe(true);
    sockets[0].emit('close');timers.shift()!();await flush();sockets[1].emit('open');
    expect(lines.slice(-2)).toEqual(['[CloudLiveEvents] Live events connected (agent-dms wake active)','[CloudLiveEvents] Live events reconnected (agent-dms wake active)']);
    client.stop();
  });
  it('stops the socket when sign-out ends the lifecycle',async()=>{
    const socket=new SocketFake();const client=new CloudLiveEventsClient({token:async()=> 'access',userId:async()=> 'u1',signedIn:async()=>true,socket:()=>socket,dispatch:vi.fn(),setInterval:()=>1 as any,clearInterval:vi.fn(),clearTimeout:vi.fn()});
    client.start();await flush();client.stop();expect(socket.closed).toBe(1);
  });
});
