// SPDX-License-Identifier: GPL-2.0-or-later

import type { CapturePipAssignment } from './CapturePipAssignmentPolicy';

export type CapturePipSlot = keyof CapturePipAssignment;

export interface CapturePipSlotSource {
  id: string;
  type: string;
  name: string;
  on: boolean;
}

export interface CapturePipSlotOption {
  id: string;
  label: string;
  active: boolean;
}

/** Selects active video sources for the two PiP slots without changing source lifecycle. */
export class CapturePipSlotPicker {
  options(
    slot: CapturePipSlot,
    assignment: CapturePipAssignment,
    sources: readonly CapturePipSlotSource[],
  ): CapturePipSlotOption[] {
    return sources
      .filter(source => source.on && (source.type === 'screen' || source.type === 'camera'))
      .map(source => ({
        id: source.id,
        label: source.name || source.id,
        active: source.id === assignment[slot],
      }));
  }

  pick(
    slot: CapturePipSlot,
    sourceId: string,
    assignment: CapturePipAssignment,
    sources: readonly CapturePipSlotSource[],
  ): void {
    const source = sources.find(candidate => candidate.id === sourceId
      && candidate.on
      && (candidate.type === 'screen' || candidate.type === 'camera'));
    if (!source || assignment[slot] === sourceId) return;

    const otherSlot: CapturePipSlot = slot === 'primary' ? 'pip' : 'primary';
    const previousSourceId = assignment[slot];
    assignment[slot] = source.id;
    if (assignment[otherSlot] === source.id) assignment[otherSlot] = previousSourceId;
  }
}
