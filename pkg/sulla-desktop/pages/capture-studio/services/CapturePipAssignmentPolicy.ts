// SPDX-License-Identifier: GPL-2.0-or-later

export interface CapturePipAssignment {
  primary: string;
  pip: string;
}

export interface CapturePipAssignmentSource {
  id: string;
  type: string;
}

/** Keeps screen-first assignment rules isolated from source lifecycle handling. */
export class CapturePipAssignmentPolicy {
  apply(
    assignment: CapturePipAssignment,
    videoSources: readonly CapturePipAssignmentSource[],
    layout: string,
  ): void {
    if (layout !== 'pip') return;

    const screens = videoSources.filter(source => source.type === 'screen');
    if (screens.length === 0) return;

    const primaryScreen = screens.find(source => source.id === assignment.primary) ?? screens[0];
    if (!primaryScreen) return;
    assignment.primary = primaryScreen.id;

    const cameras = videoSources.filter(source => source.type === 'camera');
    const pipCamera = cameras.find(source => source.id === assignment.pip && source.id !== assignment.primary)
      ?? cameras.find(source => source.id !== assignment.primary);
    const otherVideoSource = videoSources.find(source => source.id !== assignment.primary);
    assignment.pip = (pipCamera ?? otherVideoSource)?.id ?? '';
  }
}
