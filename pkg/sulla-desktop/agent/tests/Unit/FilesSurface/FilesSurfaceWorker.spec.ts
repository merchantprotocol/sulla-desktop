// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for the files_surface_* tool adapter (QA path epic, PR #5030): it resolves only
// Sulla Files documents/spreadsheets and binds every call to the caller's own identity.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  containerRequest: vi.fn(),
  service: {} as Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock('../../../files/containerClient', () => ({ filesContainerRequest: harness.containerRequest }));
vi.mock('@pkg/main/filesSurface/FilesSurfaceService', () => ({ FilesSurfaceService: { getInstance: () => harness.service } }));

import { filesSurfaceToolManifests } from '../../../tools/files_surface/manifests';
import { FilesSurfaceWorker } from '../../../tools/files_surface/worker';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';

const json = (body: unknown) => ({ status: 200, json: async() => body }) as Response;

function tool(name: string, metadata: Record<string, unknown> = { threadId: 'thread-1', jobId: 'job-a' }) {
  const manifest = filesSurfaceToolManifests.find(candidate => candidate.name === name)!;
  const instance = new FilesSurfaceWorker();
  instance.name = manifest.name;
  instance.schemaDef = manifest.schemaDef;
  instance.metadata.category = manifest.category;
  instance.metadata.operationTypes = manifest.operationTypes as any;
  return (input: unknown) => instance.invoke(input, { metadata } as any);
}

let resolved: Record<string, unknown> | undefined;

beforeEach(() => {
  toolDecisionPort.register({ requiresApproval: async() => false, request: async() => { throw new Error('not expected') } });
  resolved = { kind: 'file', fileId: 'file-1', collectionId: 'collection-1', folderPath: 'Projects/qa' };
  harness.containerRequest.mockReset();
  harness.containerRequest.mockImplementation(async(path: string) => {
    if (path.startsWith('/v1/files/resolve?')) return json(resolved);
    if (path === '/v1/agent-files/file-9') return json({ file: { id: 'file-9', collection_id: 'collection-9', path: 'Reports/q4.xlsx' } });
    if (path.startsWith('/v1/agent-files/')) throw new Error('Sulla Files file not found');
    throw new Error(`Unexpected Files endpoint ${ path }`);
  });
  harness.service = Object.fromEntries(['open', 'list', 'read', 'click', 'hover', 'type', 'press', 'copy', 'cut', 'paste', 'clipboardSet', 'clipboardGet', 'screenshot', 'setViewport', 'close']
    .map(method => [method, vi.fn(async() => ({ ok: method }))]));
  harness.service.list = vi.fn(() => []) as any;
  harness.service.close = vi.fn(() => ({ closed: true })) as any;
});
afterEach(() => { toolDecisionPort.register(new UnavailableToolDecisionPort()); });

describe('files_surface_open path handling', () => {
  // Story: S1 an agent opens a real Files document by its Files path
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the wrong file/collection passed to the hidden editor, or a /mnt/sulla-files prefix not stripped
  it.each([
    ['Projects/qa/plan.md'],
    ['/mnt/sulla-files/Projects/qa/plan.md'],
    ['  Projects\\qa\\plan.md  '],
  ])('resolves %j to the Files document and opens it for the caller', async(path) => {
    const result = await tool('files_surface_open')({ path, viewport: { width: 390, height: 844 } });

    expect(result.success).toBe(true);
    expect(harness.containerRequest).toHaveBeenCalledWith(
      `/v1/files/resolve?path=${ encodeURIComponent('/mnt/sulla-files/Projects/qa/plan.md') }`, expect.anything(), expect.anything());
    expect(harness.service.open).toHaveBeenCalledWith('job-a',
      { fileId: 'file-1', path: 'Projects/qa/plan.md', collectionId: 'collection-1' }, { width: 390, height: 844 });
  });

  // Story: S1 agents can only reach files inside Sulla Files
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: path traversal ('..'), absolute host paths, Windows drives, or URL schemes reaching the resolver or a renderer
  it.each([
    ['../secrets.md', /inside Sulla Files/],
    ['Projects/../../etc/passwd', /inside Sulla Files/],
    ['/mnt/sulla-files/Projects/./plan.md', /inside Sulla Files/],
    ['Projects//plan.md', /inside Sulla Files/],
    ['/etc/passwd', /paths outside Sulla Files are not allowed/],
    ['/mnt/sulla-filesX/plan.md', /paths outside Sulla Files are not allowed/],
    ['C:/Users/me/plan.md', /paths outside Sulla Files are not allowed/],
    ['C:\\Users\\me\\plan.md', /paths outside Sulla Files are not allowed/],
    ['file:///etc/passwd', /paths outside Sulla Files are not allowed/],
    ['https://example.test/plan.md', /paths outside Sulla Files are not allowed/],
    ['/mnt/sulla-files', /not a folder/],
    ['/mnt/sulla-files/', /not a folder/],
    ['   ', /inside Sulla Files/],
  ])('refuses %j before any Files lookup or surface', async(path, message) => {
    const result = await tool('files_surface_open')({ path });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(message);
    expect(harness.containerRequest).not.toHaveBeenCalled();
    expect(harness.service.open).not.toHaveBeenCalled();
  });

  // Story: S1 only documents and spreadsheets that open in the real editor are accepted
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: folders, missing files, or images opened as a broken hidden editor
  it.each([
    [{ kind: 'folder', fileId: undefined, collectionId: 'collection-1' }, 'Projects/qa', /not a folder/],
    [undefined, 'Projects/qa/missing.md', /path was not found/],
    [{ kind: 'file', fileId: 'img-1', collectionId: 'collection-1', folderPath: 'Projects/qa' }, 'Projects/qa/photo.png', /document and spreadsheet files/],
  ])('refuses resolution %j for %s without opening a surface', async(resolution, path, message) => {
    resolved = resolution as any;
    const result = await tool('files_surface_open')({ path });
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(message);
    expect(harness.service.open).not.toHaveBeenCalled();
  });

  // Story: S1 an agent opens a spreadsheet by file id
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: file_id lookups using the wrong collection/path, or an unknown id surfacing a raw transport error
  it('opens a spreadsheet by file_id and reports an unknown id clearly', async() => {
    expect((await tool('files_surface_open')({ file_id: 'file-9' })).success).toBe(true);
    expect(harness.service.open).toHaveBeenCalledWith('job-a', { fileId: 'file-9', path: 'Reports/q4.xlsx', collectionId: 'collection-9' }, undefined);

    const missing = await tool('files_surface_open')({ file_id: 'nope' });
    expect(missing.success).toBe(false);
    expect(String(missing.error)).toMatch('That Sulla Files file_id was not found');

    const neither = await tool('files_surface_open')({});
    expect(String(neither.error)).toMatch('path or file_id is required');
  });
});

describe('files_surface caller identity', () => {
  // Story: S5 only the opening agent can operate a surface
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: two sub-agents in one thread sharing custody (thread id used instead of job id), or a caller-supplied id trusted
  it('binds each call to the job id when present, else the thread, never to input fields', async() => {
    await tool('files_surface_read', { threadId: 'shared-thread', jobId: 'job-a' })({ surface_id: ' s-1 ', callerId: 'job-b' });
    await tool('files_surface_read', { threadId: 'shared-thread', jobId: 'job-b' })({ surface_id: 's-1' });
    await tool('files_surface_read', { threadId: 'solo-thread' })({ surface_id: 's-1' });

    expect(harness.service.read.mock.calls).toEqual([['job-a', 's-1'], ['job-b', 's-1'], ['solo-thread', 's-1']]);
  });

  // Story: S2/S3/S4 every tool reaches the matching service operation with its arguments
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a tool wired to the wrong operation (e.g. cut calling copy) or modifiers/viewport dropped
  it('routes each files_surface tool to its service operation', async() => {
    const id = { surface_id: 's-1' };
    await tool('files_surface_click')({ ...id, selector: '.cell' });
    await tool('files_surface_hover')({ ...id, x: 3, y: 4 });
    await tool('files_surface_type')({ ...id, text: 'a\nb' });
    await tool('files_surface_press')({ ...id, key: 'Tab', shift: true, meta: true });
    await tool('files_surface_copy')(id);
    await tool('files_surface_cut')(id);
    await tool('files_surface_paste')(id);
    await tool('files_surface_clipboard_set')({ ...id, data: { 'text/plain': 'x' } });
    await tool('files_surface_clipboard_get')(id);
    await tool('files_surface_screenshot')({ ...id, path: '/tmp/s.png', viewport: { width: 390, height: 844 } });
    await tool('files_surface_set_viewport')({ ...id, width: 1440, height: 900 });
    await tool('files_surface_close')(id);
    await tool('files_surface_list')({});

    const s = harness.service;
    expect(s.click).toHaveBeenCalledWith('job-a', 's-1', '.cell', undefined, undefined);
    expect(s.hover).toHaveBeenCalledWith('job-a', 's-1', undefined, 3, 4);
    expect(s.type).toHaveBeenCalledWith('job-a', 's-1', 'a\nb');
    expect(s.press).toHaveBeenCalledWith('job-a', 's-1', 'Tab', { shift: true, meta: true, ctrl: undefined, alt: undefined });
    expect(s.copy).toHaveBeenCalledWith('job-a', 's-1');
    expect(s.cut).toHaveBeenCalledWith('job-a', 's-1');
    expect(s.paste).toHaveBeenCalledWith('job-a', 's-1');
    expect(s.clipboardSet).toHaveBeenCalledWith('job-a', 's-1', { 'text/plain': 'x' });
    expect(s.clipboardGet).toHaveBeenCalledWith('job-a', 's-1');
    expect(s.screenshot).toHaveBeenCalledWith('job-a', 's-1', '/tmp/s.png', { width: 390, height: 844 });
    expect(s.setViewport).toHaveBeenCalledWith('job-a', 's-1', { width: 1440, height: 900 });
    expect(s.close).toHaveBeenCalledWith('job-a', 's-1');
    expect(s.list).toHaveBeenCalledWith('job-a');
  });

  // Story: S5 a refused custody check reaches the agent as a failed tool call
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the "not owned" error swallowed into a success response
  it('surfaces the custody refusal as a failed tool result', async() => {
    harness.service.type = vi.fn(() => { throw new Error('Files surface not found or not owned by this caller') });
    const result = await tool('files_surface_type')({ surface_id: 's-1', text: 'x' });
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch('not found or not owned');
  });
});
