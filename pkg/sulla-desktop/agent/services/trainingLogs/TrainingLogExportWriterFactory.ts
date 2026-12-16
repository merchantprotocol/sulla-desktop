// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { trainingLogsPreference } from '../TrainingLogsPreference';
import { WalletCallIdRegistry } from '../WalletCallIdRegistry';
import { WalletProvenanceFilter } from '../WalletProvenanceFilter';

import { TrainingLogExportWriter, type TrainingLogsPreferenceSource } from './TrainingLogExportWriter';

/**
 * Builds the training-log export writer for the logger. Call create() once
 * and keep the writer for the life of the process; it follows the
 * preference by itself.
 *
 * Pass the transcript's shared WalletCallIdRegistry so the export's wallet
 * filter knows every wallet call id from this and earlier runs from the
 * first event on.
 */
export class TrainingLogExportWriterFactory {
  constructor(private readonly walletCallIds: WalletCallIdRegistry = new WalletCallIdRegistry()) {}

  create(preference: TrainingLogsPreferenceSource = trainingLogsPreference): TrainingLogExportWriter {
    return new TrainingLogExportWriter(preference, undefined, undefined, new WalletProvenanceFilter(this.walletCallIds));
  }
}
