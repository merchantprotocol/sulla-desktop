// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PlaybookPublisher } from '@pkg/agent/tools/chat/playbook/PlaybookPublisher';
import { PlaybookSanitizerCheck } from '@pkg/agent/tools/chat/playbook/PlaybookSanitizerCheck';
import { toolRegistry } from '@pkg/agent/tools/registry';
import '@pkg/agent/tools/manifests';

import type {
  PlaybookArtifactGateway,
  PlaybookFilesGateway,
  PlaybookPaneGateway,
  ShowPlaybookInPaneInput,
  ResolvedPlaybookPath,
  WritePlaybookFileInput,
} from '@pkg/agent/tools/chat/playbook/PlaybookGateways';

const fixtures = join(__dirname, 'fixtures', 'playbook');
const exampleSpec = JSON.parse(readFileSync(join(fixtures, 'playbook-example.json'), 'utf8'));
const goldenFromRenderMjs = readFileSync(join(fixtures, 'render-mjs-golden.html'), 'utf8').trim();

const NAME = 'Playbook · Synthetic goal';
const FILE = '/mnt/sulla-files/Projects/demo/Playbook · Synthetic goal.html';
const ctx = { threadId: 'thread-1', filesContext: {} as any };

/** In-memory Sulla Files + pane + artifacts. Only the outside edge is faked. */
class Desk {
  folder: ResolvedPlaybookPath | null = { collectionId: 'c1', kind: 'folder', folderPath: 'Projects/demo' };
  existing: { content: string; fileId: string; versionId: string } | null = null;
  specFiles = new Map<string, string>();
  writes: WritePlaybookFileInput[] = [];
  paneShown = 0;
  paneRequests: ShowPlaybookInPaneInput[] = [];
  paneReject: string | null = null;
  artifactsCreated: any[] = [];

  files: PlaybookFilesGateway = {
    resolvePath: async (p: string) => {
      if (p === '/mnt/sulla-files/Projects/demo') return this.folder;
      if (p === FILE && this.existing) return { collectionId: 'c1', kind: 'file', fileId: this.existing.fileId };
      if (this.specFiles.has(p)) return { collectionId: 'c1', kind: 'file', fileId: `spec:${ p }` };
      return null;
    },
    readFileText: async (fileId: string) => {
      if (fileId.startsWith('spec:')) {
        return { fileId, versionId: 'sv', collectionId: 'c1', path: 'spec.json', content: this.specFiles.get(fileId.slice(5))! };
      }
      return { fileId, versionId: this.existing!.versionId, collectionId: 'c1', path: 'Projects/demo/x.html', content: this.existing!.content };
    },
    writeHtmlFile: async(input: WritePlaybookFileInput) => {
      this.writes.push(input);
      this.existing = { content: input.content, fileId: input.fileId ?? 'f1', versionId: `v${ this.writes.length }` };
      return { fileId: this.existing.fileId, versionId: this.existing.versionId, collectionId: input.collectionId, path: input.path };
    },
  };

  pane: PlaybookPaneGateway = {
    showFile: async(input) => {
      this.paneShown++;
      this.paneRequests.push(input);
      if (this.paneReject) return { status: 'rejected', message: this.paneReject } as any;
      return { status: 'shown' } as any;
    },
  };

  artifacts: PlaybookArtifactGateway = {
    find:     async() => null,
    openFile: async() => ({ artifact: { id: 'a1', version: 1 } } as any),
    create:   async(_t: string, input: any) => {
      this.artifactsCreated.push(input);
      return { artifact: { id: 'a1', version: 1, kind: 'html', content: input.content } } as any;
    },
    update:   async(_t: string, _id: string, input: any) => ({ id: 'a1', version: 2, content: input.content } as any),
    close:    async() => ({ id: 'a1', version: 3 } as any),
  };

  publisher() {
    return new PlaybookPublisher(undefined, undefined, undefined, undefined, undefined, this.files, this.pane, this.artifacts);
  }
}

const strip = (html: string) => html.replace(/ data-playbook-sha256="[0-9a-f]{64}"/, '').trim();

// Story: Jonathon (and every agent) publishes a Playbook with the built-in command and gets the same page the old publish-playbook kit produced
// Asked: 2026-12-26 · Source: Epic C brief (worktrees-path-notice PROJECT.md), C1
// Catches: the built-in renderer drifting from the kit's render.mjs --doc --app-theme output
describe('chat/publish_playbook output matches the kit renderer (C1)', () => {
  it('renders the kit example spec to the same HTML as render.mjs', async() => {
    const desk = new Desk();
    await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    expect(strip(desk.writes[0].content)).toBe(goldenFromRenderMjs);
  });

  it('writes Projects/<project>/Playbook · <title>.html in place and replies OK', async() => {
    const desk = new Desk();
    const first = await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    const second = await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    expect(first.summaryText.startsWith('OK')).toBe(true);
    expect(desk.writes[0].path).toBe('Projects/demo/Playbook · Synthetic goal.html');
    expect(desk.writes[1].fileId).toBe('f1'); // second publish overwrites the same file, no duplicate
    expect(second.destination).toBe('pane');
    expect(desk.paneShown).toBe(2);
  });

  // Story: Jonathon's passive Playbook publish stays quiet when its drawer was closed, while focus:true explicitly reopens it
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: default publish reopening a dismissed drawer or focused publish failing to request a reopen
  it('passes explicit reopen only for focus:true on the primary Files-plus-pane publish path', async() => {
    const passiveDesk = new Desk();
    await passiveDesk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    expect(passiveDesk.paneRequests).toHaveLength(1);
    expect(passiveDesk.paneRequests[0].reopenIfClosed).toBe(false);

    const focusedDesk = new Desk();
    await focusedDesk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec, focus: true }, ctx);
    expect(focusedDesk.paneRequests).toHaveLength(1);
    expect(focusedDesk.paneRequests[0].reopenIfClosed).toBe(true);
  });

  it('reads the spec from a Sulla Files path when specFile is given', async() => {
    const desk = new Desk();
    desk.specFiles.set('/mnt/sulla-files/Projects/demo/spec.json', JSON.stringify(exampleSpec));
    await desk.publisher().publish({ name: NAME, project: 'demo', specFile: '/mnt/sulla-files/Projects/demo/spec.json' }, ctx);
    expect(strip(desk.writes[0].content)).toBe(goldenFromRenderMjs);
  });
});

// Story: A bad Playbook is refused before anything is saved, so the human never sees a broken or unsafe page
// Asked: 2026-12-26 · Source: Epic C brief, C1 (same refusals as publish-playbook.mjs)
// Catches: missing fields, markdown, scripts or oversized pages being saved or shown
describe('chat/publish_playbook refusals (C1)', () => {
  const blocks = [{ type: 'heading', title: 'Playbook · x', subtitle: 'y' }];

  it.each([
    ['missing name', { project: 'demo', spec: { blocks } }, /name/],
    ['missing project', { name: NAME, spec: { blocks } }, /project/],
    ['neither spec nor specFile', { name: NAME, project: 'demo' }, /spec/],
    ['both spec and specFile', { name: NAME, project: 'demo', spec: { blocks }, specFile: '/mnt/sulla-files/a.json' }, /either spec or specFile/],
    ['bad status', { name: NAME, project: 'demo', spec: { blocks }, status: 'paused' }, /status/],
    ['name not starting with Playbook', { name: 'Notes', project: 'demo', spec: { blocks } }, /Playbook/],
  ])('refuses %s and saves nothing', async(_label, input, message) => {
    const desk = new Desk();
    await expect(desk.publisher().publish(input as any, ctx)).rejects.toThrow(message);
    expect(desk.writes).toHaveLength(0);
    expect(desk.paneShown).toBe(0);
  });

  it('refuses markdown blocks and markdown inside text', async() => {
    const desk = new Desk();
    await expect(desk.publisher().publish({ name: NAME, project: 'demo', spec: { blocks: [{ type: 'markdown', text: '# hi' }] } }, ctx)).rejects.toThrow(/markdown/i);
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    await expect(desk.publisher().publish({ name: NAME, project: 'demo', spec: { blocks: [{ type: 'heading', title: 'Playbook · x', subtitle: table }] } }, ctx)).rejects.toThrow(/markdown/i);
    expect(desk.writes).toHaveLength(0);
  });

  it('refuses HTML the chat sanitizer would strip (script) and saves nothing', async() => {
    const desk = new Desk();
    const evilRenderer = { render: () => '<html><div class="sv-root"><script>alert(1)</script></div></html>' } as any;
    const publisher = new PlaybookPublisher(undefined, evilRenderer, undefined, undefined, undefined, desk.files, desk.pane, desk.artifacts);
    await expect(publisher.publish({ name: NAME, project: 'demo', spec: { blocks } }, ctx)).rejects.toThrow();
    expect(desk.writes).toHaveLength(0);
    expect(() => new PlaybookSanitizerCheck().assertClean('<div class="sv-root"><img src=x onerror=alert(1)></div>')).toThrow();
  });

  it('refuses a page over the ~120 KB limit and saves nothing', async() => {
    const desk = new Desk();
    const hugeRenderer = { render: () => `<html><div class="sv-root">${ 'a'.repeat(130_000) }</div></html>` } as any;
    const publisher = new PlaybookPublisher(undefined, hugeRenderer, undefined, undefined, undefined, desk.files, desk.pane, desk.artifacts);
    await expect(publisher.publish({ name: NAME, project: 'demo', spec: { blocks } }, ctx)).rejects.toThrow(/120 KB/);
    expect(desk.writes).toHaveLength(0);
  });
});

// Story: A Playbook the human edited is never silently overwritten by an agent
// Asked: 2026-12-26 · Source: Epic C brief, C1 (human-edit refusal)
// Catches: an agent publish wiping the human's edits to the Playbook file
describe('chat/publish_playbook human-edit guard (C1)', () => {
  it('refuses to overwrite an edited or hand-made Playbook unless acknowledgeHumanEdits is true', async() => {
    const desk = new Desk();
    await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    desk.existing!.content = desk.existing!.content.replace('</div></html>', '<p>human note</p></div></html>');
    const edited = desk.existing!.content;
    const before = desk.writes.length;

    await expect(desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx)).rejects.toThrow(/human edited/i);
    expect(desk.writes).toHaveLength(before);
    expect(desk.existing!.content).toBe(edited);

    const ok = await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec, acknowledgeHumanEdits: true }, ctx);
    expect(ok.summaryText.startsWith('OK')).toBe(true);
    expect(desk.writes).toHaveLength(before + 1);
  });

  it('treats a pre-existing unstamped Playbook file as human-made', async() => {
    const desk = new Desk();
    desk.existing = { content: '<html><div class="sv-root">old</div></html>', fileId: 'f9', versionId: 'v0' };
    await expect(desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx)).rejects.toThrow(/human edited/i);
    expect(desk.writes).toHaveLength(0);
  });
});

// Story: The Playbook still shows up for the human even when the project folder is missing or the pane is unsupported
// Asked: 2026-12-26 · Source: Epic C brief, C1/C2 (pane first, sidebar artifact fallback)
// Catches: a publish that silently shows nothing
describe('chat/publish_playbook fallback (C1)', () => {
  it('falls back to a sidebar artifact when the project folder is missing', async() => {
    const desk = new Desk();
    desk.folder = null;
    const result = await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    expect(result.summaryText.startsWith('OK')).toBe(true);
    expect(result.destination).toBe('sidebar artifact');
    expect(desk.writes).toHaveLength(0);
    expect(desk.artifactsCreated).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/Project folder is missing/);
  });

  it('falls back to a sidebar artifact when pane placement is unsupported', async() => {
    const desk = new Desk();
    desk.paneReject = 'unsupported placement';
    const result = await desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, ctx);
    expect(result.destination).toBe('sidebar artifact');
  });
});

// Story: Chats, the Coding Manager and hidden workers can call the Playbook publisher with no install or copy
// Asked: 2026-12-26 · Source: Epic C brief, C2
// Catches: the command not being in the tool catalog, so agents fall back to copying the kit to /tmp and npm install
describe('chat/publish_playbook is a built-in tool (C2)', () => {
  it('is registered in the chat category and loads without installing anything', async() => {
    expect(toolRegistry.getToolNamesForCategory('chat')).toContain('publish_playbook');
    const tool = await toolRegistry.getTool('publish_playbook');
    expect(tool.name).toBe('publish_playbook');
    expect(Object.keys(toolRegistry.getSchemaDef('publish_playbook') ?? {})).toEqual(
      expect.arrayContaining(['name', 'project', 'spec', 'specFile', 'status', 'focus', 'acknowledgeHumanEdits']),
    );
  });

  it('refuses a call that is not from a chat thread', async() => {
    const desk = new Desk();
    await expect(desk.publisher().publish({ name: NAME, project: 'demo', spec: exampleSpec }, { ...ctx, threadId: '' })).rejects.toThrow(/chat thread/);
  });
});
