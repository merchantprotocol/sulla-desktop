// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { CapturePipSlotPicker, type CapturePipSlotSource } from './CapturePipSlotPicker';

describe('CapturePipSlotPicker', () => {
  it('lists only on screen and camera sources', () => {
    // risk: source visibility — audio and stopped video must never be offered as preview content.
    const picker = new CapturePipSlotPicker();
    const sources: CapturePipSlotSource[] = [
      { id: 'screen:main', type: 'screen', name: 'Main display', on: true },
      { id: 'camera:front', type: 'camera', name: 'Front camera', on: true },
      { id: 'screen:off', type: 'screen', name: 'Stopped display', on: false },
      { id: 'camera:off', type: 'camera', name: 'Stopped camera', on: false },
      { id: 'mic', type: 'mic', name: 'Microphone', on: true },
      { id: 'system', type: 'system', name: 'System audio', on: true },
    ];

    expect(picker.options('primary', { primary: 'screen:main', pip: 'camera:front' }, sources)).toEqual([
      { id: 'screen:main', label: 'Main display', active: true },
      { id: 'camera:front', label: 'Front camera', active: false },
    ]);
  });

  it('marks the current stream active independently for each spot', () => {
    // risk: user intent — each menu must check the stream currently assigned to the clicked slot.
    const picker = new CapturePipSlotPicker();
    const assignment = { primary: 'screen', pip: 'camera' };
    const sources: CapturePipSlotSource[] = [
      { id: 'screen', type: 'screen', name: 'Screen', on: true },
      { id: 'camera', type: 'camera', name: 'Camera', on: true },
    ];

    expect(picker.options('primary', assignment, sources).map(option => option.active)).toEqual([true, false]);
    expect(picker.options('pip', assignment, sources).map(option => option.active)).toEqual([false, true]);
  });

  it('sets the chosen stream in one spot and preserves all other assignment data', () => {
    // risk: assignment integrity — picking must not start a stream or mutate unrelated state.
    const picker = new CapturePipSlotPicker();
    const marker = { untouched: true };
    const assignment = { primary: 'screen', pip: 'camera', marker };
    const sources: CapturePipSlotSource[] = [
      { id: 'screen', type: 'screen', name: 'Screen', on: true },
      { id: 'camera', type: 'camera', name: 'Camera', on: true },
      { id: 'screen:second', type: 'screen', name: 'Second screen', on: true },
      { id: 'camera:second', type: 'camera', name: 'Second camera', on: true },
    ];

    picker.pick('primary', 'screen:second', assignment, sources);

    expect(assignment).toEqual({ primary: 'screen:second', pip: 'camera', marker });
    picker.pick('pip', 'camera:second', assignment, sources);
    expect(assignment).toEqual({ primary: 'screen:second', pip: 'camera:second', marker });
    expect(assignment.marker).toBe(marker);
  });

  it('swaps assignments when the chosen stream is already in the other spot', () => {
    // risk: duplicate preview — the same source must never occupy both slots after a pick.
    const picker = new CapturePipSlotPicker();
    const assignment = { primary: 'screen', pip: 'camera' };
    const sources: CapturePipSlotSource[] = [
      { id: 'screen', type: 'screen', name: 'Screen', on: true },
      { id: 'camera', type: 'camera', name: 'Camera', on: true },
    ];

    picker.pick('primary', 'camera', assignment, sources);

    expect(assignment).toEqual({ primary: 'camera', pip: 'screen' });
  });

  it('ignores off, audio, and unknown source ids', () => {
    // risk: source lifecycle — menu actions cannot turn on or assign sources that are not active video.
    const picker = new CapturePipSlotPicker();
    const assignment = { primary: 'screen', pip: 'camera' };
    const sources: CapturePipSlotSource[] = [
      { id: 'screen', type: 'screen', name: 'Screen', on: true },
      { id: 'camera', type: 'camera', name: 'Camera', on: false },
      { id: 'mic', type: 'mic', name: 'Microphone', on: true },
    ];

    picker.pick('primary', 'camera', assignment, sources);
    picker.pick('primary', 'mic', assignment, sources);
    picker.pick('pip', 'missing', assignment, sources);

    expect(assignment).toEqual({ primary: 'screen', pip: 'camera' });
  });

  it('does nothing when the chosen stream already occupies the requested spot', () => {
    // risk: assignment stability — selecting the checked item must not disturb the other slot.
    const picker = new CapturePipSlotPicker();
    const assignment = { primary: 'screen', pip: 'camera' };
    const sources: CapturePipSlotSource[] = [
      { id: 'screen', type: 'screen', name: 'Screen', on: true },
      { id: 'camera', type: 'camera', name: 'Camera', on: true },
    ];

    picker.pick('primary', 'screen', assignment, sources);

    expect(assignment).toEqual({ primary: 'screen', pip: 'camera' });
  });
});
