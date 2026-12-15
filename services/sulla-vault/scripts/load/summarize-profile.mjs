// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function main(argv) {
  const directory = argv[0];
  const output = argv[1];
  if (!directory || !output) throw new Error('Usage: node summarize-profile.mjs <profile-directory> <output.json>');
  const profileName = (await readdir(directory)).find(name => name.endsWith('.cpuprofile'));
  if (!profileName) throw new Error('CPU profile artifact was not produced');
  const profile = JSON.parse(await readFile(join(directory, profileName), 'utf8'));
  const nodes = new Map(profile.nodes.map(node => [node.id, node.callFrame]));
  const totals = new Map();
  for (let index = 0; index < profile.samples.length; index++) {
    const frame = nodes.get(profile.samples[index]);
    if (!frame) continue;
    const key = `${ frame.url || 'node:internal' }:${ Number(frame.lineNumber) + 1 } · ${ frame.functionName || '(anonymous)' }`;
    totals.set(key, (totals.get(key) ?? 0) + Number(profile.timeDeltas[index] ?? 0));
  }
  const totalMicros = [...totals.values()].reduce((sum, value) => sum + value, 0);
  const summary = {
    format: 'sulla-vault-cpu-summary/v1',
    profileFile: profileName,
    sampledMilliseconds: Math.round(totalMicros / 100) / 10,
    topSelfTime: [...totals.entries()].sort((left, right) => right[1] - left[1]).slice(0, 20).map(([source, microseconds]) => ({
      source,
      selfMilliseconds: Math.round(microseconds / 100) / 10,
      selfPercent: totalMicros ? Math.round(10_000 * microseconds / totalMicros) / 100 : 0,
    })),
  };
  await writeFile(output, `${ JSON.stringify(summary, null, 2) }\n`);
  process.stdout.write(`${ JSON.stringify(summary) }\n`);
}

await main(process.argv.slice(2));
