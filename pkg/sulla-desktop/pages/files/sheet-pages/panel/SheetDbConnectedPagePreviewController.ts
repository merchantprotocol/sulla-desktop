// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetDbPageFrameBridge } from '../SheetDbPageFrameBridge';
import type { FilesDataSource } from '../../types';

/** Opens a saved page through the normal sandboxed Files preview and sheet-page bridge. */
export class SheetDbConnectedPagePreviewController {
  private readonly bridge = new SheetDbPageFrameBridge();
  private frame?:HTMLIFrameElement;
  private activeToken = '';
  private generation = 0;
  private attached = false;
  private disposed = false;
  private readonly onMessage = (event:MessageEvent):void => this.bridge.handleMessage(event);

  constructor(private readonly files:FilesDataSource, private readonly collectionId:string) {}

  attach(frame:HTMLIFrameElement):void {
    if (this.disposed) return;
    if (!this.attached) {
      window.addEventListener('message', this.onMessage);
      this.attached = true;
    }
    this.frame = frame;
    this.bridge.render(frame, false);
  }

  async open(pageFileId:string):Promise<string> {
    const generation = ++this.generation;
    const frame = this.frame;
    if (!frame || this.disposed) return '';
    this.bridge.render(frame, false);
    this.revokeCurrent();
    frame.removeAttribute('src');
    if (!this.files.openHtmlPreview) return '';
    try {
      const preview = await this.files.openHtmlPreview(this.collectionId, pageFileId);
      if (this.disposed || generation !== this.generation || frame !== this.frame) {
        this.revoke(preview.token);
        return '';
      }
      this.activeToken = preview.token;
      frame.setAttribute('src', preview.url);
      this.bridge.render(frame, true);
      return preview.url;
    }
    catch { return '' }
  }

  renderSavedPage():void {
    if (this.frame && !this.disposed) this.bridge.render(this.frame, true);
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    if (this.attached) window.removeEventListener('message', this.onMessage);
    this.attached = false;
    this.bridge.dispose();
    this.revokeCurrent();
    this.frame = undefined;
  }

  private revokeCurrent():void {
    const token = this.activeToken;
    this.activeToken = '';
    if (token) this.revoke(token);
  }

  private revoke(token:string):void {
    void Promise.resolve(this.files.revokeHtmlPreview?.(token)).catch(() => undefined);
  }
}
