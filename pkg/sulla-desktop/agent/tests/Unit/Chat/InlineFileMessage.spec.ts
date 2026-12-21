// @vitest-environment jsdom
/*
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { shallowRef } from 'vue';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn() } }));
vi.mock('@pkg/composables/useBrowserTabs', () => ({ openWorkspaceTab: vi.fn() }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ isAgentWindowSender: vi.fn() }));
vi.mock('@pkg/main/sullaFilesClient', () => ({
  FilesApiError: class FilesApiError extends Error {
    constructor(message:string, readonly status:number) { super(message); }
  },
}));

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { FilesApiError } from '@pkg/main/sullaFilesClient';
import { INLINE_HTML_PREVIEW_PARTITION } from '@pkg/shared/inlineHtmlPreview';
import { SullaFilesIpcMediaService } from '@pkg/main/SullaFilesIpcMediaService';
import { SullaFilesIpcPreviewReadService } from '@pkg/main/SullaFilesIpcPreviewReadService';
import { SullaFilesIpcUploadHandlers } from '@pkg/main/SullaFilesIpcUploadHandlers';
import { ChatPaneController, type ChatPaneShowOutcome } from '@pkg/pages/chat/services/pane/ChatPaneController';
import { CHAT_PANE_CONTROLLER_KEY, type ChatPaneHandle } from '@pkg/pages/chat/services/pane/ChatPaneInjection';
import { ChatPaneStateStore } from '@pkg/pages/chat/services/pane/ChatPaneStateStore';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';
import InlineFileCard from '../../../../pages/chat/components/files/InlineFileCard.vue';
import InlineFileMessage from '../../../../pages/chat/components/files/InlineFileMessage.vue';

const source = '<!doctype html><html><head><style>@font-face{font-family:PreviewFace;src:url("./fonts/preview.woff2")}</style></head><body><img src="./images/hero.png"><script>window.previewRan = true;</script></body></html>';
const assetBaseUrl = 'sulla-files-preview://fixture-token/Projects/synthetic/page.html';

describe('InlineFileMessage HTML preview assets', () => {
  it('uses the Files capability URL in an isolated webview and revokes it when the card unmounts', async() => {
    // risk: data access and resource lifecycle — relative assets use the authorized Files URL, and its temporary access token must not outlive the card.
    const invoke = ipcRenderer.invoke as any;
    invoke.mockReset();
    invoke.mockImplementation(async(channel: string) => {
      if (channel === 'sulla-files:preview-read') return {
        state:'ready', kind:'html', content:source, truncated:false,
        document:{ id:'file-id', path:'Projects/synthetic/page.html', name:'page.html', mime:'text/html', size:source.length, currentVersionId:'version-id' },
      };
      if (channel === 'sulla-files:preview-read-cancel') return undefined;
      if (channel === 'files:preview:open') return { token:'fixture-token', url:assetBaseUrl };
      if (channel === 'files:preview:revoke') return undefined;
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });

    const wrapper = mount(InlineFileMessage, { props:{ reference:{ fileId:'file-id', collectionId:'collection-id', toolCallId:'tool-call-id', threadId:'thread-id' } } });
    await flushPromises();

    const guest = wrapper.get('webview');
    expect(wrapper.findAll('iframe')).toHaveLength(0);
    expect(guest.attributes('partition')).toBe(INLINE_HTML_PREVIEW_PARTITION);
    expect(guest.attributes('webpreferences')).toBe('nodeIntegration=no,contextIsolation=yes,sandbox=yes,webSecurity=yes,disableDialogs=yes,nodeIntegrationInSubFrames=no,nodeIntegrationInWorker=no');
    expect(decodeURIComponent((guest.attributes('src') ?? '').slice('data:text/html;charset=utf-8,'.length)))
      .toBe(source.replace('<head>', `<head><base href="${assetBaseUrl}">`));
    expect(invoke).toHaveBeenNthCalledWith(1, 'sulla-files:preview-read', { fileId:'file-id', requestId: expect.any(String) });
    const requestId = invoke.mock.calls[0]?.[1]?.requestId;
    expect(invoke).toHaveBeenNthCalledWith(2, 'files:preview:open', { collectionId:'collection-id', fileId:'file-id' });

    wrapper.unmount();

    expect(invoke).toHaveBeenCalledWith('files:preview:revoke', { token:'fixture-token' });
    expect(invoke).toHaveBeenCalledWith('sulla-files:preview-read-cancel', { requestId });
  });

  it('still renders the HTML when the optional Files asset grant fails', async() => {
    // risk: preview availability — a failed asset capability must not hide otherwise-authorized HTML content.
    const invoke = ipcRenderer.invoke as any;
    invoke.mockReset();
    invoke.mockImplementation(async(channel: string) => {
      if (channel === 'sulla-files:preview-read') return {
        state:'ready', kind:'html', content:source, truncated:false,
        document:{ id:'file-id', path:'Projects/synthetic/page.html', name:'page.html', mime:'text/html', size:source.length, currentVersionId:'version-id' },
      };
      if (channel === 'sulla-files:preview-read-cancel') return undefined;
      if (channel === 'files:preview:open') throw new Error('Files asset service unavailable');
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });

    const wrapper = mount(InlineFileMessage, { props:{ reference:{ fileId:'file-id', collectionId:'collection-id', toolCallId:'tool-call-id', threadId:'thread-id' } } });
    await flushPromises();

    const guest = wrapper.get('webview');
    expect(wrapper.find('.file-error').exists()).toBe(false);
    expect(decodeURIComponent((guest.attributes('src') ?? '').slice('data:text/html;charset=utf-8,'.length))).toBe(source);
    wrapper.unmount();
  });

  it('revokes a capability that resolves after the card unmounts mid-grant', async() => {
    // risk: authorization lifecycle — a late grant must not leave an active Files capability after its preview is gone.
    const invoke = ipcRenderer.invoke as any;
    invoke.mockReset();
    let resolveGrant!: (grant: { token: string; url: string }) => void;
    invoke.mockImplementation((channel: string) => {
      if (channel === 'sulla-files:preview-read') return Promise.resolve({
        state:'ready', kind:'html', content:source, truncated:false,
        document:{ id:'file-id', path:'Projects/synthetic/page.html', name:'page.html', mime:'text/html', size:source.length, currentVersionId:'version-id' },
      });
      if (channel === 'sulla-files:preview-read-cancel') return Promise.resolve(undefined);
      if (channel === 'files:preview:open') return new Promise(resolve => { resolveGrant = resolve; });
      if (channel === 'files:preview:revoke') return Promise.resolve(undefined);
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });

    const wrapper = mount(InlineFileMessage, { props:{ reference:{ fileId:'file-id', collectionId:'collection-id', toolCallId:'tool-call-id', threadId:'thread-id' } } });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('files:preview:open', { collectionId:'collection-id', fileId:'file-id' }));
    wrapper.unmount();
    resolveGrant({ token:'late-token', url:assetBaseUrl });
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith('files:preview:revoke', { token:'late-token' });
  });
});

describe('InlineFileMessage media previews', () => {
  const mediaDocument = (path:string, mime:string) => ({
    id:'file-id', path, mime, size:5, collection_id:'collection-id', current_version_id:'version-id', deleted_at:null,
    version:{ id:'version-id', size:5 },
  });

  function mediaHarness(document:ReturnType<typeof mediaDocument>, metadataError?:Error) {
    let protocolHandler:((request:Request) => Promise<Response>) | undefined;
    const protocol = {
      isProtocolHandled: vi.fn(() => false),
      handle: vi.fn((_scheme:string, handler:(request:Request) => Promise<Response>) => { protocolHandler = handler; }),
    };
    const mediaStream = vi.fn(async() => new Response('range-data', {
      status:206,
      headers:{ 'content-type':document.mime, 'content-range':'bytes 0-9/10', 'accept-ranges':'bytes' },
    }));
    const mediaService = new SullaFilesIpcMediaService(protocol as never, { stream:mediaStream } as never);
    mediaService.initialize();

    const client = {
      currentAuthorityId: vi.fn(async() => 'account-a'),
      json: vi.fn(async() => { if (metadataError) throw metadataError; return document; }),
      stream: vi.fn(),
    };
    const previewRead = new SullaFilesIpcPreviewReadService({ client } as never);
    const registered = new Map<string, (event:any, input:any) => unknown>();
    new SullaFilesIpcUploadHandlers(
      { json:client.json } as never,
      {} as never,
      mediaService,
      {} as never,
      { warn:vi.fn(), error:vi.fn() },
    ).registerMedia({ handle:(channel, handler) => { registered.set(channel, handler); } });

    const invoke = ipcRenderer.invoke as any;
    invoke.mockReset();
    invoke.mockImplementation(async(channel:string, input:any) => {
      if (channel === 'sulla-files:preview-read') return previewRead.read(input.fileId);
      if (channel === 'sulla-files:preview-read-cancel') return { cancelled:false };
      if (channel === 'files-ui:media-url') return registered.get(channel)!({ senderFrame:{ url:'app://.' } }, input);
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });

    const wrapper = mount(InlineFileMessage, { props:{ reference:{ fileId:'file-id', collectionId:'collection-id', toolCallId:'tool-call-id', threadId:'thread-id' } } });
    return { wrapper, invoke, client, mediaStream, getProtocolHandler:() => protocolHandler };
  }

  it.each([
    { kind:'audio', path:'Recordings/clip.wav', mime:'audio/wav' },
    { kind:'video', path:'Recordings/clip.webm', mime:'video/webm' },
  ] as const)('maps an authorized $kind file to a streaming media source', async({ kind, path, mime }) => {
    // risk: privacy + data integrity — inline media must use the authorized streaming capability, pin its version, and never copy the full media body into chat IPC.
    const { wrapper, invoke, client, mediaStream, getProtocolHandler } = mediaHarness(mediaDocument(path, mime));
    await flushPromises();

    const file = wrapper.findComponent(InlineFileCard).props('file');
    expect(file.preview).toMatchObject({ kind:'media', mediaType:kind });
    expect((file.preview as { source:string }).source).toMatch(/^sulla-files-media:\/\/content\/[0-9a-f-]{36}$/i);
    expect(client.stream).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('files-ui:media-url', { fileId:'file-id', versionId:'version-id' });

    const source = (file.preview as { source:string }).source;
    const response = await getProtocolHandler()!(new Request(source, { headers:{ range:'bytes=0-9' } }));
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 0-9/10');
    expect(await response.text()).toBe('range-data');
    expect(mediaStream).toHaveBeenCalledWith('/v1/files/file-id/preview?versionId=version-id', {
      method:'GET', headers:{ range:'bytes=0-9' },
    }, expect.anything());

    wrapper.unmount();
  });

  it('keeps a Files access denial denied without requesting a media capability', async() => {
    // risk: permissions — an inaccessible chat file must not become a media URL or an empty/ready preview.
    const { wrapper, invoke } = mediaHarness(mediaDocument('Recordings/private.wav', 'audio/wav'), new FilesApiError('Forbidden', 403));
    await flushPromises();

    expect(wrapper.findComponent(InlineFileCard).props('file')).toMatchObject({ status:'access-denied' });
    expect(invoke).not.toHaveBeenCalledWith('files-ui:media-url', expect.anything());
    wrapper.unmount();
  });
});

describe('InlineFileMessage Side pane promotion', () => {
  // Story: Clicking Side pane on an inline file card opens the file in the real ChatPaneController as a user action, including reopening after the human closed the pane and repeated clicks
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: Side pane button failing to open a real ChatPaneController, using origin:"agent" (blocked by userClosed), reusing requestId (duplicate suppression), or showing when no pane is provided
  it('promotes the file into a real ChatPaneController with origin user, reopens after userClosed, and mints a fresh requestId on repeat clicks', async() => {
    const invoke = ipcRenderer.invoke as any;
    invoke.mockReset();
    invoke.mockImplementation(async(channel: string) => {
      if (channel === 'sulla-files:preview-read') {
        return {
          state: 'ready', kind: 'html', content: source, truncated: false,
          document: { id: 'file-id', path: 'Projects/synthetic/page.html', name: 'page.html', mime: 'text/html', size: source.length, currentVersionId: 'version-id' },
        };
      }
      if (channel === 'files:preview:open') return { token: 'fixture-token', url: assetBaseUrl };
      if (channel === 'files:preview:revoke' || channel === 'sulla-files:preview-read-cancel') return undefined;
      throw new Error(`Unexpected IPC channel: ${ channel }`);
    });

    // Without CHAT_PANE_CONTROLLER_KEY, no Side pane button is shown.
    const withoutPane = mount(InlineFileMessage, {
      props: { reference: { fileId: 'file-id', collectionId: 'collection-id', toolCallId: 'tool-call-id', threadId: 'thread-1' } },
    });
    await flushPromises();
    expect(withoutPane.find('[aria-label="Show page.html in side pane"]').exists()).toBe(false);
    withoutPane.unmount();

    // With a real ChatPaneController provided via CHAT_PANE_CONTROLLER_KEY:
    const controller = new ChatPaneController('thread-1', new ChatPaneStateStore(null));
    const events: ChatPaneShowEvent[] = [];
    const outcomes: ChatPaneShowOutcome[] = [];
    const paneHandle: ChatPaneHandle = {
      controller: shallowRef(controller),
      show:       async(event: ChatPaneShowEvent) => {
        events.push(event);
        const outcome = controller.apply(event);
        outcomes.push(outcome);
        return outcome;
      },
    };

    // Simulate user previously closing the pane (userClosed: true).
    controller.close();
    expect(controller.snapshot().userClosed).toBe(true);
    expect(controller.snapshot().open).toBe(false);

    const wrapper = mount(InlineFileMessage, {
      props:  { reference: { fileId: 'file-id', collectionId: 'collection-id', toolCallId: 'tool-call-id', threadId: 'thread-1' } },
      global: { provide: { [CHAT_PANE_CONTROLLER_KEY as symbol]: paneHandle } },
    });
    await flushPromises();

    const sidePaneButton = wrapper.get('[aria-label="Show page.html in side pane"]');

    // Click 1: reopens despite userClosed === true.
    await sidePaneButton.trigger('click');
    await flushPromises();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      threadId: 'thread-1',
      origin:   'user',
      item:     { kind: 'file', fileId: 'file-id', path: 'Projects/synthetic/page.html', name: 'page.html' },
    });
    expect(typeof events[0].requestId).toBe('string');
    expect(events[0].requestId.length).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(events[0].shownAt))).toBe(false);
    expect(outcomes[0]).toBe('shown');
    expect(controller.snapshot()).toMatchObject({
      open:       true,
      userClosed: false,
      item:       { kind: 'file', fileId: 'file-id', path: 'Projects/synthetic/page.html', name: 'page.html' },
    });

    // Click 2 while already open: fresh requestId (not 'duplicate').
    await sidePaneButton.trigger('click');
    await flushPromises();
    expect(events).toHaveLength(2);
    expect(events[1].requestId).not.toBe(events[0].requestId);
    expect(outcomes[1]).toBe('unchanged');

    // Close again and click 3: reopens cleanly with another fresh requestId.
    controller.close();
    expect(controller.snapshot().open).toBe(false);
    await sidePaneButton.trigger('click');
    await flushPromises();
    expect(events).toHaveLength(3);
    expect(events[2].requestId).not.toBe(events[1].requestId);
    expect(outcomes[2]).toBe('shown');
    expect(controller.snapshot().open).toBe(true);
    expect(controller.snapshot().userClosed).toBe(false);

    wrapper.unmount();
  });
});
