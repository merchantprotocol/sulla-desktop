// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { trainingLogsPreference } from '../TrainingLogsPreference';

import { TrainingLogExportWriter, type TrainingLogsPreferenceSource } from './TrainingLogExportWriter';

/**
 * Builds the training-log export writer for the logger. Call create() once
 * and keep the writer for the life of the process; it follows the
 * preference by itself.
 */
export class TrainingLogExportWriterFactory {
  create(preference: TrainingLogsPreferenceSource = trainingLogsPreference): TrainingLogExportWriter {
    return new TrainingLogExportWriter(preference);
  }
}
