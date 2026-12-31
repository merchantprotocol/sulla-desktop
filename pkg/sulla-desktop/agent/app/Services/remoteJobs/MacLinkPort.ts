// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  LinkChannel,
  LinkEphemeralHandler,
  LinkHandler,
  LinkPeer,
  LinkSendOptions,
  LinkSendReceipt,
  LinkStreamPosition,
  MacLink,
  MacLinkEvent,
} from '../../../../main/macLink/MacLinkContract';

/** Containerized agent services have no Electron main process or paired Macs. */
class UnavailableMacLink implements MacLink {
  localDeviceId(): string { return 'local'; }
  peers(): LinkPeer[] { return []; }
  peer(_deviceId: string): LinkPeer | undefined { return undefined; }

  send<TBody>(
    _to: string,
    _channel: LinkChannel,
    _type: string,
    _body: TBody,
    _options?: LinkSendOptions,
  ): Promise<LinkSendReceipt> {
    return Promise.reject(new Error('Mac Link is unavailable in this runtime.'));
  }

  sendEphemeral<TBody extends LinkStreamPosition>(
    _to: string,
    _channel: LinkChannel,
    _type: string,
    _body: TBody,
  ): boolean {
    return false;
  }

  handle<TBody>(_channel: LinkChannel, _handler: LinkHandler<TBody>): () => void {
    return () => undefined;
  }

  onEphemeral<TBody extends LinkStreamPosition>(_channel: LinkChannel, _listener: LinkEphemeralHandler<TBody>): () => void {
    return () => undefined;
  }

  on(_listener: (event: MacLinkEvent) => void): () => void {
    return () => undefined;
  }

  pending(_deviceId: string, _channel?: LinkChannel): Promise<number> {
    return Promise.resolve(0);
  }
}

/** Agent-side port for the main-process Mac Link, with a safe services-image fallback. */
export class MacLinkPort {
  private static readonly unavailable = new UnavailableMacLink();
  private static linkSource: () => MacLink = () => MacLinkPort.unavailable;

  static instance(): MacLink {
    return MacLinkPort.linkSource();
  }

  /** Main registers a lazy getter so Mac Link replacement remains visible to agent services. */
  static register(linkSource: () => MacLink): void {
    MacLinkPort.linkSource = linkSource;
  }

  static isErrorCode(error: unknown, code: string): boolean {
    return error instanceof Error && error.name === 'MacLinkError'
      && (error as Error & { code?: unknown }).code === code;
  }
}
