// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as yauzl from 'yauzl';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SullaPluginCli } from '../../../../../../packages/plugin-sdk/src/cli/SullaPluginCli';
import { Semver } from '../../../../../../packages/plugin-sdk/src/manifest/Semver';
import { DeterministicZipWriter } from '../../../../../../packages/plugin-sdk/src/pack/DeterministicZipWriter';

const repoRoot = path.resolve(__dirname, '../../../../../..');
const created: string[] = [];

class CapturedOutput {
  readonly lines: string[] = [];
  readonly errors: string[] = [];
  out = (line: string) => { this.lines.push(line) };
  err = (line: string) => { this.errors.push(line) };
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-sdk-spec-'));
  created.push(dir);
  return dir;
}

function validManifest(): Record<string, any> {
  return {
    apiVersion:    'sulla-plugin/v1',
    id:            'com.example.spec',
    name:          'Spec Plugin',
    version:       '1.2.3',
    author:        { name: 'Spec', url: 'https://example.com' },
    sullaApi:      '^1.0.0',
    permissions:   ['chat.agents.read', 'network'],
    network:       { origins: ['https://api.example.com'] },
    contributions: {
      chat_header_action: { title: 'Spec', icon: 'icon.svg', opens: 'chat_side_panel' },
      chat_side_panel:    { title: 'Spec', entry: 'panel.html', defaultWidth: 320 },
    },
  };
}

function pluginDir(manifest: unknown, files: Record<string, string> = { 'panel.html': '<p>hi</p>', 'icon.svg': '<svg/>' }): string {
  const dir = tempDir();
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  fs.writeFileSync(path.join(dir, 'sulla-plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  return dir;
}

async function cli(args: string[], cwd = tempDir()) {
  const output = new CapturedOutput();
  const code = await new SullaPluginCli(output, undefined, undefined, cwd).run(args);
  return { code, output, cwd };
}

function readZip(file: string): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const entries: Record<string, string> = {};
      zip.on('entry', entry => zip.openReadStream(entry, (streamError, stream) => {
        if (streamError || !stream) return reject(streamError);
        const chunks: Buffer[] = [];
        stream.on('data', chunk => chunks.push(chunk));
        stream.on('end', () => { entries[entry.fileName] = Buffer.concat(chunks).toString('utf8'); zip.readEntry() });
      }));
      zip.on('end', () => resolve(entries));
      zip.readEntry();
    });
  });
}

afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('sulla-plugin validate', () => {
  it('accepts a valid plugin folder', async() => {
    const { code, output } = await cli(['validate', pluginDir(validManifest())]);
    expect(output.errors).toEqual([]);
    expect(code).toBe(0);
  });

  it.each(['hello-plugin', 'hostile-test-plugin'])('accepts the shipped example %s', async name => {
    const { code, output } = await cli(['validate', path.join(repoRoot, 'examples/plugins', name)]);
    expect(output.errors).toEqual([]);
    expect(code).toBe(0);
  });

  // risk: policy, every case here is a manifest Desktop refuses at install
  const invalid: Array<[string, (m: Record<string, any>) => void, RegExp]> = [
    ['wrong apiVersion', m => { m.apiVersion = 'sulla-plugin/v2' }, /apiVersion must be "sulla-plugin\/v1"/],
    ['uppercase id', m => { m.id = 'Com.Example.Spec' }, /id "Com\.Example\.Spec" must match/],
    ['too-short id', m => { m.id = 'ab' }, /id "ab" must match/],
    ['non-semver version', m => { m.version = '1.0' }, /version "1\.0" is not a valid semver version/],
    ['v-prefixed version', m => { m.version = 'v1.0.0' }, /version "v1\.0\.0" is not a valid semver version/],
    ['bad sullaApi range', m => { m.sullaApi = 'latest' }, /sullaApi "latest" is not a valid semver range/],
    ['sullaApi excluding host 1.0.0', m => { m.sullaApi = '^2.0.0' }, /does not include the plugin API 1\.0\.0/],
    ['unknown permission', m => { m.permissions = ['vault.read'] }, /unknown permission "vault\.read"/],
    ['duplicate permission', m => { m.permissions = ['storage', 'storage'] }, /permission "storage" is listed twice/],
    ['permissions not an array', m => { m.permissions = 'storage' }, /permissions must be an array/],
    ['origins without network permission', m => { m.permissions = ['chat.agents.read'] }, /network\.origins requires the "network" permission/],
    ['http origin', m => { m.network.origins = ['http://api.example.com'] }, /must use https/],
    ['origin with a path', m => { m.network.origins = ['https://api.example.com/v1'] }, /must be a bare origin/],
    ['unknown top-level field', m => { m.nodeIntegration = true }, /unknown manifest field "nodeIntegration"/],
    ['unknown slot', m => { m.contributions.toolbar = { title: 'x', entry: 'panel.html' } }, /unknown contribution slot "toolbar"/],
    ['no slots', m => { m.contributions = {} }, /at least one slot/],
    ['missing entry file', m => { m.contributions.chat_side_panel.entry = 'missing.html' }, /chat_side_panel\.entry "missing\.html" is missing from the package/],
    ['entry escaping the package', m => { m.contributions.chat_side_panel.entry = '../panel.html' }, /must be a relative path inside the package/],
    ['entry that is not html', m => { m.contributions.chat_side_panel.entry = 'icon.svg' }, /entry must be an \.html file/],
    ['header action without side panel', m => { delete m.contributions.chat_side_panel }, /chat_header_action opens chat_side_panel, which is not declared/],
    ['header action opening something else', m => { m.contributions.chat_header_action.opens = 'settings_page' }, /opens must be "chat_side_panel"/],
    ['panel width out of range', m => { m.contributions.chat_side_panel.defaultWidth = 2000 }, /defaultWidth must be an integer from 240 to 960/],
    ['unknown field inside a slot', m => { m.contributions.chat_side_panel.preload = 'evil.js' }, /unknown field "preload" in chat_side_panel/],
    ['http author url', m => { m.author.url = 'http://example.com' }, /author\.url must be an https URL/],
    ['missing name', m => { delete m.name }, /name must be a non-empty string/],
    ['missing icon file', m => { m.icon = 'nope.svg' }, /icon "nope\.svg" is missing from the package/],
  ];

  it.each(invalid)('rejects %s', async(_label, mutate, message) => {
    const manifest = validManifest();
    mutate(manifest);
    const { code, output } = await cli(['validate', pluginDir(manifest)]);
    expect(code).toBe(1);
    expect(output.errors.join('\n')).toMatch(message);
  });

  it('reports every problem at once, not just the first', async() => {
    const manifest = validManifest();
    manifest.id = 'X';
    manifest.permissions = ['shell'];
    const { output } = await cli(['validate', pluginDir(manifest)]);
    expect(output.errors.join('\n')).toMatch(/id "X"/);
    expect(output.errors.join('\n')).toMatch(/unknown permission "shell"/);
  });

  it('rejects a folder without sulla-plugin.json, or with broken JSON', async() => {
    const empty = tempDir();
    fs.writeFileSync(path.join(empty, 'panel.html'), '');
    expect((await cli(['validate', empty])).code).toBe(1);
    const broken = await cli(['validate', pluginDir('{ not json')]);
    expect(broken.code).toBe(1);
    expect(broken.output.errors.join('\n')).toMatch(/not valid JSON/);
  });

  // risk: policy, symlinks could smuggle files from outside the package
  it('rejects a symlink inside the package', async() => {
    const dir = pluginDir(validManifest());
    fs.symlinkSync('/etc/hosts', path.join(dir, 'hosts.txt'));
    const { code, output } = await cli(['validate', dir]);
    expect(code).toBe(1);
    expect(output.errors.join('\n')).toMatch(/symlinks are not allowed: hosts\.txt/);
  });

  it('rejects a package over 20 MB unzipped', async() => {
    const dir = pluginDir(validManifest());
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(20 * 1024 * 1024 + 1));
    const { code, output } = await cli(['validate', dir]);
    expect(code).toBe(1);
    expect(output.errors.join('\n')).toMatch(/larger than 20971520 bytes/);
  });

  it('exits 2 on a bad command line', async() => {
    expect((await cli([])).code).toBe(2);
    expect((await cli(['publish', 'x'])).code).toBe(2);
    expect((await cli(['validate'])).code).toBe(2);
  });
});

describe('Semver ranges used by sullaApi', () => {
  const semver = new Semver();
  it.each([
    ['1.0.0', '^1.0.0', true], ['1.9.9', '^1.0.0', true], ['2.0.0', '^1.0.0', false],
    ['0.2.5', '^0.2.0', true], ['0.3.0', '^0.2.0', false], ['1.2.9', '~1.2.0', true], ['1.3.0', '~1.2.0', false],
    ['1.0.0', '>=1.0.0 <2.0.0', true], ['2.0.0', '>=1.0.0 <2.0.0', false], ['1.0.0', '1.x', true], ['1.0.0', '*', true],
    ['3.0.0', '^1.0.0 || ^3.0.0', true], ['1.0.0', '1.0.0', true], ['1.0.1', '1.0.0', false], ['1.0.0', '>1', false],
  ])('%s satisfies %s → %s', (version, range, expected) => {
    expect(semver.satisfies(version, range)).toBe(expected);
  });

  it.each(['latest', '', '1.0.0 - 2.0.0', '^', '1.x.3', '>=a'])('rejects range %j', range => {
    expect(semver.isValidRange(range)).toBe(false);
  });
});

describe('sulla-plugin pack', () => {
  function packedSha(result: { output: CapturedOutput }): string {
    const line = result.output.lines.find(text => text.startsWith('sha256 '));
    expect(line).toBeDefined();
    return line!.slice('sha256 '.length);
  }

  // risk: data accuracy, the sha256 is what Cloud signs and Desktop verifies
  it('is deterministic: same files give the same zip bytes and sha256, regardless of order and mtime', async() => {
    const files = { 'panel.html': '<p>hello</p>', 'icon.svg': '<svg/>', 'js/app.js': 'console.log(1)\n'.repeat(200) };
    const first = pluginDir(validManifest(), files);
    const reversed = Object.fromEntries(Object.entries(files).reverse());
    const second = pluginDir(validManifest(), reversed);
    const later = new Date('2031-05-05T05:05:05Z');
    for (const name of Object.keys(files)) fs.utimesSync(path.join(second, name), later, later);

    const out = tempDir();
    const a = await cli(['pack', first, '--out', 'a.zip'], out);
    const again = await cli(['pack', first, '--out', 'a2.zip'], out);
    const b = await cli(['pack', second, '--out', 'b.zip'], out);
    expect([a.code, again.code, b.code]).toEqual([0, 0, 0]);
    expect(packedSha(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(packedSha(again)).toBe(packedSha(a));
    expect(packedSha(b)).toBe(packedSha(a));
    expect(fs.readFileSync(path.join(out, 'b.zip')).equals(fs.readFileSync(path.join(out, 'a.zip')))).toBe(true);
    expect(createHash('sha256').update(fs.readFileSync(path.join(out, 'a.zip'))).digest('hex')).toBe(packedSha(a));
  });

  // risk: data accuracy, byte-identical output whatever order files are read in and whenever it runs
  it('zip bytes do not depend on input order or the clock', () => {
    const writer = new DeterministicZipWriter();
    const a = { path: 'a.html', data: Buffer.from('<p>a</p>') };
    const b = { path: 'lib/b.js', data: Buffer.from('b()'.repeat(100)) };
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const first = writer.write([a, b]);
      vi.setSystemTime(new Date('2030-07-07T13:14:15Z'));
      const second = writer.write([b, a]);
      expect(second.equals(first)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('changes the sha256 when any file content changes', async() => {
    const out = tempDir();
    const a = await cli(['pack', pluginDir(validManifest(), { 'panel.html': '<p>a</p>', 'icon.svg': '<svg/>' }), '--out', 'a.zip'], out);
    const b = await cli(['pack', pluginDir(validManifest(), { 'panel.html': '<p>b</p>', 'icon.svg': '<svg/>' }), '--out', 'b.zip'], out);
    expect(packedSha(a)).not.toBe(packedSha(b));
  });

  it('writes a zip Desktop can extract, with exactly the package files and no dot-files', async() => {
    const dir = pluginDir(validManifest(), { 'panel.html': '<p>hi</p>', 'icon.svg': '<svg/>', 'js/app.js': 'x()', '.DS_Store': 'junk', '.git/config': 'secret' });
    const result = await cli(['pack', dir], tempDir());
    expect(result.code).toBe(0);
    const zipPath = path.join(result.cwd, 'com.example.spec-1.2.3.zip');
    const entries = await readZip(zipPath);
    expect(Object.keys(entries).sort()).toEqual(['icon.svg', 'js/app.js', 'panel.html', 'sulla-plugin.json']);
    expect(entries['js/app.js']).toBe('x()');
    expect(JSON.parse(entries['sulla-plugin.json']).id).toBe('com.example.spec');
  });

  it('writes nothing when validation fails', async() => {
    const manifest = validManifest();
    manifest.permissions = ['vault.read'];
    const result = await cli(['pack', pluginDir(manifest)], tempDir());
    expect(result.code).toBe(1);
    expect(fs.readdirSync(result.cwd)).toEqual([]);
  });

  it('refuses to write the zip inside the plugin folder (it would pack itself next time)', async() => {
    const dir = pluginDir(validManifest());
    const result = await cli(['pack', dir, '--out', path.join(dir, 'out.zip')]);
    expect(result.code).toBe(1);
    expect(fs.existsSync(path.join(dir, 'out.zip'))).toBe(false);
  });
});
