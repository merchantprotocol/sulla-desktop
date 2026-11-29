// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { describe, expect, it, vi } from 'vitest';

import { FileDownloadAction } from './FileDownloadAction';

describe('FileDownloadAction', () => {
  it('starts only one save dialog for the displayed file and version', async() => {
    let finish!: (saved: boolean) => void;
    const ipc = { invoke: vi.fn(() => new Promise<boolean>(resolve => { finish = resolve })) };
    const action = FileDownloadAction.forIpc(ipc, () => 'file');
    const pending = action.download('notes.md', 'previous');

    expect(action.state.busy).toBe(true);
    await action.download('other.md', 'latest');
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('files-ui:download-file', {
      fileId: 'file', name: 'notes.md', versionId: 'previous',
    });
    finish(true);
    await pending;
    expect(action.state).toEqual({ busy: false, error: '' });
  });

  // risk: data accuracy — citation downloads must pass the exact resolver-selected file, name, and version to IPC.
  it('resolves the authorized file name and version once while a citation download is in flight', async() => {
    let finish!: (target: { fileId: string; name: string; versionId: string }) => void;
    const ipc = { invoke: vi.fn().mockResolvedValue(true) };
    const resolvedTarget = new Promise<{ fileId: string; name: string; versionId: string }>(resolve => { finish = resolve });
    const resolveTarget = vi.fn(() => resolvedTarget);
    const action = FileDownloadAction.forResolvedIpc(ipc, resolveTarget);
    const pending = action.download('citation title', 'latest');

    expect(action.state.busy).toBe(true);
    const duplicate = action.download('second title', 'newer');
    expect(ipc.invoke).not.toHaveBeenCalled();
    finish({ fileId: 'resolved-file', name: 'actual-report.md', versionId: 'citation-version' });
    await Promise.all([pending, duplicate]);

    expect(resolveTarget).toHaveBeenCalledExactlyOnceWith();
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('files-ui:download-file', {
      fileId: 'resolved-file', name: 'actual-report.md', versionId: 'citation-version',
    });
    expect(action.state).toEqual({ busy: false, error: '' });
  });

  it('reports a failure, clears it at the start of a retry, and allows the retry to finish', async() => {
    const invoke = vi.fn().mockRejectedValueOnce(new Error('IPC failed')).mockResolvedValueOnce(true);
    const action = new FileDownloadAction(invoke);

    await action.download('notes.md');
    expect(action.state.busy).toBe(false);
    expect(action.state.error).toBeTruthy();
    const retry = action.download('notes.md');
    expect(action.state).toEqual({ busy: true, error: '' });
    await retry;
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(action.state).toEqual({ busy: false, error: '' });
  });

  // risk: data accuracy — the user must see the real reason (e.g. an ambiguous citation), not a generic message.
  it('shows the failure reason when one is given and the generic message otherwise', async() => {
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error('Two Files entries match this citation; open it from Files instead.'))
      .mockRejectedValueOnce(new Error('  '))
      .mockRejectedValueOnce('not an error');
    const action = new FileDownloadAction(invoke);

    await action.download('report.md');
    expect(action.state.error).toBe('Two Files entries match this citation; open it from Files instead.');
    await action.download('report.md');
    expect(action.state.error).toBe("Couldn't download report.md. Check your connection or that the file still exists.");
    await action.download('report.md');
    expect(action.state.error).toBe("Couldn't download report.md. Check your connection or that the file still exists.");
    expect(action.state.busy).toBe(false);
  });

  it('treats dismissal of the native dialog as cancellation, not failure', async() => {
    const ipc = { invoke: vi.fn().mockResolvedValue(false) };
    const action = FileDownloadAction.forIpc(ipc, () => 'file');

    await action.download('notes.md');
    expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('files-ui:download-file', {
      fileId: 'file', name: 'notes.md', versionId: undefined,
    });
    expect(action.state).toEqual({ busy: false, error: '' });
  });
});
