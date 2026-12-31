// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ListPairedDevicesWorker } from './list_paired_devices';

/** Older name for agents/list_paired_devices, kept so existing agents and skills keep working. */
export class ListPairedMacsWorker extends ListPairedDevicesWorker {}
