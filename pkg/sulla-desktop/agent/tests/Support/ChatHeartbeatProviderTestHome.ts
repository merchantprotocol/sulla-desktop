// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Gives the provider spec an isolated writable home even when the runner's HOME is restricted. */
export const chatHeartbeatProviderTestHome = mkdtempSync(join(tmpdir(), 'sulla-chat-heartbeat-provider-'));

process.env.XDG_DATA_HOME = chatHeartbeatProviderTestHome;
process.env.XDG_CONFIG_HOME = chatHeartbeatProviderTestHome;
process.env.XDG_CACHE_HOME = chatHeartbeatProviderTestHome;
process.env.SULLA_HOME_DIR = chatHeartbeatProviderTestHome;
