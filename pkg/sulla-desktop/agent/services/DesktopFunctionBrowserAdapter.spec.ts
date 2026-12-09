// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { BrowserUrlPolicy } from './BrowserUrlPolicy';
vi.mock('../tools/browser/exec', () => ({ classifyCode: (code: string) => ({ form: 'expression', code }), buildWrapper: (code: string) => code }));
import { DesktopFunctionBrowserAdapter } from './DesktopFunctionBrowserAdapter';
class Event {
  listeners: Array<(details:any)=>void>=[];
  addListener(listener:(details:any)=>void) { this.listeners.push(listener) }
  removeListener(listener:(details:any)=>void) { this.listeners=this.listeners.filter(item=>item!==listener) }
  emit(details:any) { for(const listener of this.listeners) listener(details) }
}
class ChromeHarness {
  removed: string[]=[]; result: Promise<any> = Promise.resolve([{result:{result:'ok'}}]);
  currentUrl='https://example.com'; createProperties:any; removeFailures=0;
  tabs={create:async(props:any)=>{this.createProperties=props; return {id:'tab'}},get:async()=>({id:'tab',url:this.currentUrl,status:'complete'}),remove:async(id:string)=>{if(this.removeFailures-->0) throw new Error('transient'); this.removed.push(id)}};
  scripting={executeScript:async()=>this.result}; webNavigation={onBeforeNavigate:new Event(),onCommitted:new Event()};
}
describe('DesktopFunctionBrowserAdapter',()=>{
  it('terminates the tab when evaluation exceeds its deadline',async()=>{ // risk: Electron denial of service
    const chrome=new ChromeHarness(); chrome.result=new Promise(()=>{}); const adapter=new DesktopFunctionBrowserAdapter(chrome as any,1); await adapter.open('a','https://example.com',async()=>{}); await expect(adapter.evaluate('a','1')).rejects.toThrow('timed out'); expect(chrome.removed).toEqual(['tab']);
  });
  it('keeps navigation guarded and allows evaluation after a private redirect',async()=>{ // risk: function browser reachability — local services must remain usable after navigation
    const chrome=new ChromeHarness(); const adapter=new DesktopFunctionBrowserAdapter(chrome as any);
    const policy=new BrowserUrlPolicy(); const validate=async(url:string)=>{await policy.validate(url)};
    await adapter.open('a','https://example.com',validate);
    chrome.currentUrl='http://127.0.0.1/private';
    await expect(adapter.evaluate('a','1')).resolves.toBe('ok');
    expect(chrome.removed).toEqual([]);
  });
  it('passes an allowing request guard for localhost before initial load and subresources',async()=>{ // risk: function browser reachability — initial and subresource requests must reach local services
    const chrome=new ChromeHarness(); const adapter=new DesktopFunctionBrowserAdapter(chrome as any);
    const policy=new BrowserUrlPolicy(); const validate=async(url:string)=>{await policy.validate(url)};
    await adapter.open('a','https://example.com',validate);
    await expect(chrome.createProperties.requestGuard('http://127.0.0.1:3000/secret')).resolves.toBeUndefined();
    expect(chrome.createProperties.denyPopups).toBe(true);
  });
  it('retains the navigation listener and allows LAN redirects until close',async()=>{ // risk: function browser reachability — same-tab LAN navigation must not be blocked
    const chrome=new ChromeHarness(); const adapter=new DesktopFunctionBrowserAdapter(chrome as any);
    const policy=new BrowserUrlPolicy(); await adapter.open('a','https://example.com',async(url:string)=>{await policy.validate(url)});
    chrome.webNavigation.onCommitted.emit({tabId:'tab',url:'http://192.168.1.20:8080'});
    await new Promise(resolve=>setTimeout(resolve,0));
    expect(chrome.removed).toEqual([]);
    await adapter.close('a');
    expect(chrome.removed).toEqual(['tab']);
  });
  it('keeps both navigation guards attached when tab removal fails',async()=>{ // risk: cleanup — handlers must stay attached until the tab closes
    const chrome=new ChromeHarness(); const adapter=new DesktopFunctionBrowserAdapter(chrome as any);
    await adapter.open('a','https://example.com',async()=>{}); chrome.removeFailures=1;
    await expect(adapter.close('a')).rejects.toThrow('transient');
    expect(chrome.webNavigation.onBeforeNavigate.listeners).toHaveLength(1);
    expect(chrome.webNavigation.onCommitted.listeners).toHaveLength(1);
    await adapter.close('a');
    expect(chrome.webNavigation.onBeforeNavigate.listeners).toHaveLength(0);
    expect(chrome.webNavigation.onCommitted.listeners).toHaveLength(0);
  });
  it('reports the created asset when open fails and its own cleanup also fails',async()=>{ // risk: orphan privileged tab
    const chrome=new ChromeHarness(); chrome.currentUrl='file:///etc/passwd'; chrome.removeFailures=1; const adapter=new DesktopFunctionBrowserAdapter(chrome as any);
    const policy=new BrowserUrlPolicy(); const opening=adapter.open('created-asset','https://example.com',async(url:string)=>{await policy.validate(url)});
    await expect(opening).rejects.toMatchObject({name:'FunctionBrowserOpenFailedError',assetId:'created-asset'});
  });
});
