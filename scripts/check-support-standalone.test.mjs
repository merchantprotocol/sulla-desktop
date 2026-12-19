// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SupportStandaloneImportChecker } from './check-support-standalone.mjs';

function withTempTree(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-support-standalone-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const fullPath = path.join(root, rel);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Story: Importing the OOP standalone import checker never triggers CLI side effects or process exit
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: top-level CLI execution running on module import and terminating test or tooling processes
test('importing SupportStandaloneImportChecker does not trigger CLI exit and uses default configuration', () => {
  const checker = new SupportStandaloneImportChecker();
  assert.deepEqual(checker.entrypoints, [...SupportStandaloneImportChecker.DEFAULT_ENTRYPOINTS]);
  assert.deepEqual(checker.forbidden, [...SupportStandaloneImportChecker.DEFAULT_FORBIDDEN]);
  assert.deepEqual([...checker.boundary], [...SupportStandaloneImportChecker.DEFAULT_BOUNDARY]);
  assert.deepEqual([...checker.allowed], [...SupportStandaloneImportChecker.DEFAULT_ALLOWED]);
});

// Story: Support Center standalone guard extracts all runtime import and re-export forms while skipping type-only syntax
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: missed multiline imports/re-exports, side-effect imports, dynamic import(), require(), or false positives on import type / export type
test('extractSpecifiers handles static, multiline, side-effect, dynamic import(), and require() while skipping type-only forms', () => {
  const checker = new SupportStandaloneImportChecker();
  const source = [
    "import defaultExport from './default-mod';",
    "import {\n  alpha,\n  beta as b,\n  type InlineType,\n} from './multiline-named';",
    "import * as ns from './namespace-mod';",
    "import def, { named } from './combined-mod';",
    "import type { AgentType } from '@pkg/agent/types';",
    "import type {\n  MultilineAgentType,\n} from '@pkg/agent/multilineTypes';",
    "import type DefaultAgentType from '@pkg/agent/defaultType';",
    "import type * as AgentNamespace from '@pkg/agent/nsType';",
    "import type from './default-named-type';",
    "export type { ExportedType } from '@pkg/agent/exportType';",
    "export type {\n  MultilineExportType,\n} from '@pkg/agent/multilineExportType';",
    "export type * from '@pkg/agent/exportAllTypes';",
    "export {\n  gamma,\n  delta as d,\n} from './multiline-reexport';",
    "export * from './star-reexport';",
    "export * as reNs from './star-as-reexport';",
    "import './side-effect';",
    "const dynSingle = import('./dynamic-single');",
    'const dynOpts = import("./dynamic-opts", { with: { type: "json" } });',
    'const dynTpl = import(`./dynamic-tpl`);',
    "const reqSingle = require('./cjs-single');",
    'const reqTpl = require(`./cjs-tpl`);',
    "const ignoredObj = obj.import('@pkg/agent/not-import');",
    "const ignoredReq = obj.require('@pkg/agent/not-require');",
    "const ignoredFn = myimport('@pkg/agent/not-fn');",
    "const ignoredReqFn = myrequire('@pkg/agent/not-req-fn');",
  ].join('\n');

  assert.deepEqual(checker.extractSpecifiers(source), [
    './default-mod',
    './multiline-named',
    './namespace-mod',
    './combined-mod',
    './default-named-type',
    './multiline-reexport',
    './star-reexport',
    './star-as-reexport',
    './side-effect',
    './dynamic-single',
    './dynamic-opts',
    './dynamic-tpl',
    './cjs-single',
    './cjs-tpl',
  ]);
});

// Story: Comment stripping ignores commented-out imports without corrupting URL strings, template literals, or regex literals
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: https:// URLs or regex slashes eating following real imports, or commented/stringified imports causing false positives
test('extractSpecifiers strips comments while preserving URL strings, template literals, and regex literals', () => {
  const checker = new SupportStandaloneImportChecker();
  const source = [
    "// import '@pkg/agent/line-comment';",
    "/*\n * import '@pkg/agent/block-comment';\n * require('@pkg/vault-broker');\n */",
    "const repoUrl = 'https://github.com/merchantprotocol/sulla-desktop';",
    "import './after-url-string';",
    "const blockMarkers = '/* not a comment';",
    "import './after-block-marker-string';",
    "const endMarker = '*/';",
    "const fakeInTemplate = `",
    "  import '@pkg/agent/inside-template';",
    "  ${require('./inside-template-expr')}",
    "  import '@pkg/agent/after-template-expr';",
    "`;",
    "import './after-template';",
    "const urlPattern = /^https?:\\/\\/example\\.com\\/'quoted'\\//i;",
    "import './after-regex';",
    "const ratio = total / count / 2;",
    "import './after-division';",
  ].join('\n');

  assert.deepEqual(checker.extractSpecifiers(source), [
    './after-url-string',
    './after-block-marker-string',
    './inside-template-expr',
    './after-template',
    './after-regex',
    './after-division',
  ]);
});

// Story: Semicolon-less class and function exports do not bleed into subsequent statements during specifier scanning
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: greedy export...from regex crossing export class/function declarations and falsely flagging unrelated strings
test('extractSpecifiers does not cross semicolon-less export class or export function declarations', () => {
  const checker = new SupportStandaloneImportChecker();
  const source = [
    "export class SupportBridge {",
    "  describe() {",
    "    return 'loaded from standalone'",
    "  }",
    "}",
    "export function formatHint() {",
    "  const note = 'hello from support'",
    "  return note",
    "}",
    "export { helper } from './real-reexport'",
    "import './after-decls'",
  ].join('\n');

  assert.deepEqual(checker.extractSpecifiers(source), [
    './real-reexport',
    './after-decls',
  ]);
});

// Story: Support Center standalone policy rejects direct and transitive forbidden imports including multiline imports and vault-broker
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: agent or vault-broker dependencies slipping back into the standalone Support Center bundle graph
test('check() detects forbidden @pkg/agent/* and vault-broker imports across direct, transitive, and multiline graphs', () => {
  withTempTree({
    'window/supportCenter.ts': [
      "import { helper } from '../main/helper';",
      "import {\n  createGitHubServiceOctokit,\n} from '@pkg/agent/tools/github/octokit';",
      'export const run = () => [helper, createGitHubServiceOctokit];',
    ].join('\n'),
    'main/helper.ts': [
      "import { readSecret } from '@pkg/vault-broker/client';",
      "const lazy = () => import('@pkg/agent/database/models/SullaSettingsModel');",
      'export const helper = { readSecret, lazy };',
    ].join('\n'),
  }, (root) => {
    const checker = new SupportStandaloneImportChecker({
      root,
      entrypoints: ['window/supportCenter.ts'],
    });
    const result = checker.check();

    assert.equal(result.passed, false);
    assert.equal(result.seenCount, 2);
    assert.deepEqual(result.violations, [
      'window/supportCenter.ts: @pkg/agent/tools/github/octokit',
      'main/helper.ts: @pkg/vault-broker/client',
      'main/helper.ts: @pkg/agent/database/models/SullaSettingsModel',
    ]);
  });
});

// Story: Support Center standalone policy respects declared boundary modules, allowed pure-data modules, and clean graphs
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: boundary traversal leaking unrelated modules into violations or rejecting allowed pure-data imports on clean graphs
test('check() respects boundary and allowed lists and passes clean transitive graphs with type-only forbidden imports', () => {
  withTempTree({
    'window/supportCenter.ts': [
      "import type { AgentSession } from '@pkg/agent/session';",
      "import { getSettings } from '@pkg/config/settingsImpl';",
      "import { DEFAULT_PROMPT } from '@pkg/agent/prompts/heartbeat';",
      "import { bridge } from './bridge';",
      'export const ok: AgentSession | unknown = { getSettings, DEFAULT_PROMPT, bridge };',
    ].join('\n'),
    'window/bridge/index.ts': [
      "import { leaf } from './leaf';",
      'export const bridge = leaf;',
    ].join('\n'),
    'window/bridge/leaf.ts': 'export const leaf = 42;\n',
    'config/settingsImpl.ts': [
      "// Boundary file: its internal lazy agent import must not be walked",
      "export const getSettings = () => import('@pkg/agent/database/models/SullaSettingsModel');",
    ].join('\n'),
    'agent/prompts/heartbeat.ts': 'export const DEFAULT_PROMPT = "heartbeat";\n',
  }, (root) => {
    const checker = new SupportStandaloneImportChecker({
      root,
      entrypoints: ['window/supportCenter.ts'],
    });
    const result = checker.check();

    assert.equal(result.passed, true);
    assert.deepEqual(result.violations, []);
    assert.ok(result.seen.includes('window/supportCenter.ts'));
    assert.ok(result.seen.includes('config/settingsImpl.ts'));
    assert.ok(result.seen.includes('window/bridge/index.ts'));
    assert.ok(result.seen.includes('window/bridge/leaf.ts'));
    assert.ok(!result.seen.includes('agent/database/models/SullaSettingsModel.ts'));
  });
});

// Story: Real repository Support Center entrypoints stay isolated from agent, vault, and updater graphs
// Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
// Catches: regressions in pkg/sulla-desktop Support Center entrypoints pulling forbidden modules into standalone builds
test('check() passes against the real repository Support Center entrypoints', () => {
  const result = new SupportStandaloneImportChecker().check();
  assert.equal(result.passed, true, `Unexpected violations:\n${result.violations.join('\n')}`);
  assert.equal(result.violations.length, 0);
  assert.ok(result.seenCount > 0);
});
