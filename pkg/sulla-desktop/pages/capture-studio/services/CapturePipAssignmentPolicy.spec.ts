// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { CapturePipAssignmentPolicy, type CapturePipAssignment, type CapturePipAssignmentSource } from './CapturePipAssignmentPolicy';

describe('CapturePipAssignmentPolicy', () => {
  it('puts the screen in primary when the camera started first', () => {
    // risk: source ordering — camera auto-start must not keep the main slot after a screen is added.
    const assignment: CapturePipAssignment = { primary: 'cam', pip: '' };
    const sources: CapturePipAssignmentSource[] = [
      { id: 'cam', type: 'camera' },
      { id: 'screen', type: 'screen' },
    ];

    new CapturePipAssignmentPolicy().apply(assignment, sources, 'pip');

    expect(assignment).toEqual({ primary: 'screen', pip: 'cam' });
  });

  it('keeps the screen primary when the screen started first', () => {
    // risk: source ordering — starting camera second must still assign it to the bubble.
    const assignment: CapturePipAssignment = { primary: 'screen', pip: 'cam' };
    const sources: CapturePipAssignmentSource[] = [
      { id: 'screen', type: 'screen' },
      { id: 'cam', type: 'camera' },
    ];

    new CapturePipAssignmentPolicy().apply(assignment, sources, 'pip');

    expect(assignment).toEqual({ primary: 'screen', pip: 'cam' });
  });

  it('keeps the camera as the sole main video while the screen is stopped and promotes the screen again on restart', () => {
    // risk: source lifecycle — stopping a screen must leave the active camera visible, and restarting it restores screen-first assignment.
    const policy = new CapturePipAssignmentPolicy();
    const assignment: CapturePipAssignment = { primary: 'cam', pip: '' };
    const camera: CapturePipAssignmentSource = { id: 'cam', type: 'camera' };

    policy.apply(assignment, [camera], 'pip');
    expect(assignment).toEqual({ primary: 'cam', pip: '' });

    policy.apply(assignment, [camera, { id: 'screen', type: 'screen' }], 'pip');
    expect(assignment).toEqual({ primary: 'screen', pip: 'cam' });
  });

  it('reconstructs screen-first assignment after reopening with stale default ids', () => {
    // risk: session initialization — stale IDs from defaults cannot leave a camera primary when both sources are active.
    const assignment: CapturePipAssignment = { primary: 'screen', pip: 'cam' };
    const sources: CapturePipAssignmentSource[] = [
      { id: 'screen:display-1', type: 'screen' },
      { id: 'camera:front', type: 'camera' },
    ];

    new CapturePipAssignmentPolicy().apply(assignment, sources, 'pip');

    expect(assignment).toEqual({ primary: 'screen:display-1', pip: 'camera:front' });
  });

  it('resets a manual swap to screen-first on the next source-change application', () => {
    // risk: user intent — source changes reapply the decided screen-first rule after a temporary manual swap.
    const assignment: CapturePipAssignment = { primary: 'cam', pip: 'screen' };
    const sources: CapturePipAssignmentSource[] = [
      { id: 'cam', type: 'camera' },
      { id: 'screen', type: 'screen' },
    ];

    new CapturePipAssignmentPolicy().apply(assignment, sources, 'pip');

    expect(assignment).toEqual({ primary: 'screen', pip: 'cam' });
  });

  it('leaves assignments untouched outside PiP', () => {
    // risk: layout isolation — PiP policy must not rewrite a Watch side-by-side assignment.
    const assignment: CapturePipAssignment = { primary: 'cam', pip: 'screen' };
    const sources: CapturePipAssignmentSource[] = [
      { id: 'cam', type: 'camera' },
      { id: 'screen', type: 'screen' },
    ];

    new CapturePipAssignmentPolicy().apply(assignment, sources, 'sidebyside');

    expect(assignment).toEqual({ primary: 'cam', pip: 'screen' });
  });

  it('keeps the selected screen primary among multiple screens and prefers the camera for PiP', () => {
    // risk: multi-source assignment — an active camera should remain the PiP source even when the previous bubble was another screen.
    const policy = new CapturePipAssignmentPolicy();
    const sources: CapturePipAssignmentSource[] = [
      { id: 'screen:first', type: 'screen' },
      { id: 'screen:selected', type: 'screen' },
      { id: 'camera:first', type: 'camera' },
      { id: 'camera:selected', type: 'camera' },
    ];
    const selectedAssignment: CapturePipAssignment = { primary: 'screen:selected', pip: 'camera:selected' };
    const staleAssignment: CapturePipAssignment = { primary: 'stale', pip: 'stale' };

    policy.apply(selectedAssignment, sources, 'pip');
    policy.apply(staleAssignment, sources, 'pip');

    expect(selectedAssignment).toEqual({ primary: 'screen:selected', pip: 'camera:selected' });
    expect(staleAssignment).toEqual({ primary: 'screen:first', pip: 'camera:first' });
  });

  it('uses another active video source in PiP when no camera is on', () => {
    // risk: video visibility — with multiple screens but no camera, the secondary source still gets a PiP slot.
    const assignment: CapturePipAssignment = { primary: 'screen:first', pip: '' };
    const sources: CapturePipAssignmentSource[] = [
      { id: 'screen:first', type: 'screen' },
      { id: 'screen:second', type: 'screen' },
    ];

    new CapturePipAssignmentPolicy().apply(assignment, sources, 'pip');

    expect(assignment).toEqual({ primary: 'screen:first', pip: 'screen:second' });
  });

  it('leaves camera-only assignments unchanged', () => {
    // risk: camera-only behavior — adding the screen-priority policy must not replace the only active camera.
    const assignment: CapturePipAssignment = { primary: 'cam', pip: '' };

    new CapturePipAssignmentPolicy().apply(assignment, [{ id: 'cam', type: 'camera' }], 'pip');

    expect(assignment).toEqual({ primary: 'cam', pip: '' });
  });
});
