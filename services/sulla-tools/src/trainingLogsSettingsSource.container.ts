// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Container replacement for pkg/sulla-desktop/agent/services/trainingLogs/EngineTrainingLogsSettingsSource.ts.
// Desktop settings.json and its settings-update event only exist in Electron's main
// process. The tools container has no saved training-logs choice, so the preference
// reads as off (its default) and never changes.

// Structural copy of the saved value shape so this file has no import that only
// resolves after the Dockerfile moves it into place.
interface TrainingLogsSettingsValue {
  enabled?:   unknown;
  directory?: unknown;
}

export class EngineTrainingLogsSettingsSource {
  current(): TrainingLogsSettingsValue | undefined {
    return undefined;
  }

  subscribe(_listener: (value: TrainingLogsSettingsValue | undefined) => void): void {
    // No settings writes happen in the container.
  }
}
