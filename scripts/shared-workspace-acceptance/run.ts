// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Entry point (composition root) of the shared-workspace acceptance harness.
// Runbook: pkg/sulla-desktop/agent/services/workspaces/README.md ("Acceptance runbook").
import { AcceptanceHarness } from './AcceptanceHarness';
import { HarnessOptionsParser, USAGE } from './HarnessOptions';
import { LocalGuestCommands } from './LocalGuestCommands';
import { HarnessClock } from './SampleStats';

const log = (line: string): void => { process.stderr.write(`${ line }\n`) };

class HarnessCli {
  async run(argv: string[]): Promise<number> {
    let options;
    try {
      options = new HarnessOptionsParser().parse(argv);
    } catch (error) {
      log(`${ (error as Error).message }\n\n${ USAGE }`);
      return 2;
    }
    if (options.help) {
      log(USAGE);
      return 0;
    }
    const identity = options.uid !== null && options.gid !== null ? { uid: options.uid, gid: options.gid } : null;
    const outcome = await new AcceptanceHarness(options, new LocalGuestCommands(identity), new HarnessClock(), log).run();
    if (!outcome.report) {
      log(`[acceptance] ${ outcome.message }`);
      return outcome.exitCode;
    }
    process.stdout.write(outcome.report.json());
    log(outcome.report.table());
    return outcome.exitCode;
  }
}

process.exitCode = await new HarnessCli().run(process.argv.slice(2));
