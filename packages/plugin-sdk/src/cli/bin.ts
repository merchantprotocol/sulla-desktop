#!/usr/bin/env node
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SullaPluginCli } from './SullaPluginCli.js';

new SullaPluginCli({ out: line => console.log(line), err: line => console.error(line) })
  .run(process.argv.slice(2))
  .then(code => { process.exitCode = code })
  .catch((error: unknown) => {
    console.error(`sulla-plugin: ${ error instanceof Error ? error.message : String(error) }`);
    process.exitCode = 1;
  });
