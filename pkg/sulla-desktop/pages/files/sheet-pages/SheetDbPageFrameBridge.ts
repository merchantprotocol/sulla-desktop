// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

interface PageMessage { type?:unknown; requestId?:unknown; bridgeToken?:unknown; operation?:unknown; payload?:unknown }
interface PageOpenResult { bridgeToken?:unknown }
interface PageResponse { type:'sulla-sheet:response'; requestId:string; ok:boolean; result?:unknown; error?:string }
interface PageChangedEvent { bridgeToken:string; subscriptionId:string; rows:unknown[]; error?:string }

/** Relays one sandboxed HTML iframe's narrowly scoped messages to privileged main-process IPC. */
export class SheetDbPageFrameBridge {
  private frame?:HTMLIFrameElement;
  private bridgeToken = '';
  private openGeneration = 0;
  private disposed = false;
  private readonly onChanged = (_event:Electron.IpcRendererEvent, message:PageChangedEvent):void => {
    if (!this.disposed && message?.bridgeToken === this.bridgeToken) {
      this.frame?.contentWindow?.postMessage({
        type:'sulla-sheet:changed', subscriptionId:message.subscriptionId, rows:message.rows, error:message.error,
      }, '*');
    }
  };

  constructor(private readonly ipc:typeof ipcRenderer = ipcRenderer) {
    this.ipc.on('sheetdb:page:changed', this.onChanged);
  }

  render(frame:HTMLIFrameElement, useSavedUrl:boolean):void {
    if (frame !== this.frame || !useSavedUrl) this.closeCurrent();
    this.frame = frame;
  }

  handleMessage(event:MessageEvent):void {
    if (this.disposed || event.source !== this.frame?.contentWindow || !this.isMessage(event.data)) return;
    if (event.data.type === 'sulla-sheet:hello') {
      void this.open(event, event.data);
      return;
    }
    if (event.data.type === 'sulla-sheet:request') void this.request(event, event.data);
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.closeCurrent();
    this.ipc.removeListener('sheetdb:page:changed', this.onChanged);
    this.frame = undefined;
  }

  private async open(event:MessageEvent, message:PageMessage):Promise<void> {
    const requestId = this.safeId(message.requestId);
    if (!requestId) return;
    this.closeCurrent();
    const generation = this.openGeneration;
    try {
      const previewToken = this.previewToken();
      if (!previewToken) throw new Error('This page has no active Files preview capability.');
      const result = await this.ipc.invoke('sheetdb:page:open', { previewToken }) as PageOpenResult;
      if (this.disposed || generation !== this.openGeneration || event.source !== this.frame?.contentWindow || typeof result?.bridgeToken !== 'string') {
        if (typeof result?.bridgeToken === 'string') void this.ipc.invoke('sheetdb:page:close', { bridgeToken:result.bridgeToken });
        return;
      }
      this.bridgeToken = result.bridgeToken;
      this.post(event, { type:'sulla-sheet:ready', requestId, bridgeToken:this.bridgeToken });
    } catch (error) {
      if (generation !== this.openGeneration || event.source !== this.frame?.contentWindow) return;
      this.post(event, { type:'sulla-sheet:ready', requestId, error:this.errorMessage(error) });
    }
  }

  private payloadRecord(payload:unknown):Record<string, unknown> {
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  }

  private async request(event:MessageEvent, message:PageMessage):Promise<void> {
    const requestId = this.safeId(message.requestId);
    if (!requestId) return;
    const generation = this.openGeneration;
    const bridgeToken = this.bridgeToken;
    try {
      if (!bridgeToken || message.bridgeToken !== bridgeToken) throw new Error('Stale sheet bridge token. Reload the page.');
      if (typeof message.operation !== 'string') throw new Error('Sheet page request is missing an operation.');
      const result = await this.ipc.invoke('sheetdb:page:request', {
        bridgeToken,
        operation:message.operation,
        payload:this.payloadRecord(message.payload),
      });
      if (this.disposed || generation !== this.openGeneration || event.source !== this.frame?.contentWindow) return;
      this.post(event, { type:'sulla-sheet:response', requestId, ok:true, result });
    } catch (error) {
      if (generation !== this.openGeneration || event.source !== this.frame?.contentWindow) return;
      this.post(event, { type:'sulla-sheet:response', requestId, ok:false, error:this.errorMessage(error) });
    }
  }

  private previewToken():string {
    const source = this.frame?.getAttribute('src') ?? '';
    try {
      const url = new URL(source);
      return url.protocol === 'sulla-files-preview:' ? url.hostname : '';
    } catch { return '' }
  }

  private post(event:MessageEvent, message:PageResponse | { type:'sulla-sheet:ready'; requestId:string; bridgeToken?:string; error?:string }):void {
    if (event.source !== this.frame?.contentWindow) return;
    (event.source as Window).postMessage(message, '*');
  }

  private closeCurrent():void {
    this.openGeneration += 1;
    const token = this.bridgeToken;
    this.bridgeToken = '';
    if (token) void this.ipc.invoke('sheetdb:page:close', { bridgeToken:token }).catch(() => undefined);
  }

  private safeId(value:unknown):string {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) ? value : '';
  }

  private isMessage(value:unknown):value is PageMessage {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  private errorMessage(error:unknown):string {
    return error instanceof Error ? error.message : String(error);
  }
}
