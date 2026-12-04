// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import CaptureCanvas from './CaptureCanvas.vue';

const defaults = {
  screenStream: null,
  cameraStream: null,
  currentLayout: 'sidebyside',
  primarySource: null,
  pipSource: null,
  audioOnlySources: 'No sources',
  audioOnlySourceId: '',
  pausedSources: {},
  channels: [],
  watchSources: [],
  screenSourceOptions: [],
  cameraDeviceOptions: [],
  audioInputOptions: [],
  activeWindowTracking: false,
  recording: false,
  micQualityMode: 'raw',
  micQualityModes: [{ id: 'raw', label: 'Raw' }],
  systemAudioMode: 'none',
};

function makeSource(id: string, type: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id, type, name, on: true,
    isVideo: type === 'screen' || type === 'camera',
    state: 'recording' as const,
    details: 'Live source',
    ...overrides,
  };
}

function mountCanvas(props: Record<string, unknown> = {}) {
  return mount(CaptureCanvas, { props: { ...defaults, ...props } });
}

describe('CaptureCanvas Watch stream wiring', () => {
  it('emits exact source IDs from screen, mic, and system rows', async() => {
    const watchSources = [
      makeSource('screen:secondary', 'screen', 'Second display'),
      makeSource('mic:usb-3', 'mic', 'Microphone'),
      makeSource('system:loopback', 'system', 'System Audio'),
    ];
    const wrapper = mountCanvas({ watchSources });
    const rows = wrapper.findAll('.watch-stream-row');

    await rows[0].trigger('contextmenu');
    await rows[1].trigger('contextmenu');
    await rows[2].trigger('contextmenu');

    expect(wrapper.emitted('show-screen-menu')?.[0]?.[1]).toBe('screen:secondary');
    expect(wrapper.emitted('show-audio-menu')?.[0]?.[1]).toBe('mic:usb-3');
    expect(wrapper.emitted('show-audio-menu')?.[1]?.[1]).toBe('system:loopback');
    wrapper.unmount();
  });

  it('emits the selected audio source from the aggregate audio-only preview', async() => {
    const wrapper = mountCanvas({
      currentLayout: 'audioonly',
      audioOnlySources: 'System Audio',
      audioOnlySourceId: 'system',
      channels: [],
    });

    await wrapper.find('.audio-only-display').trigger('contextmenu');

    expect(wrapper.emitted('show-audio-menu')?.[0]?.[1]).toBe('system');
    wrapper.unmount();
  });

  it('selects a main preview locally without changing primary/PiP recording assignments', async() => {
    // risk: recording assignment isolation — changing the Watch selection must remain view-local.
    const primary = { id: 'screen:display', type: 'screen', name: 'Display', on: true, isVideo: true };
    const pip = { id: 'camera:usb', type: 'camera', name: 'Camera', on: true, isVideo: true };
    const wrapper = mountCanvas({
      primarySource: primary,
      pipSource: pip,
      watchSources: [makeSource(primary.id, 'screen', primary.name), makeSource(pip.id, 'camera', pip.name)],
    });

    const cameraRow = wrapper.findAll('.watch-stream-row').find(row => row.text().includes('Camera'))!;
    await cameraRow.trigger('click');

    expect(cameraRow.attributes('aria-pressed')).toBe('true');
    expect(wrapper.find('.watch-player').attributes('data-source-id')).toBe('camera:usb');
    expect(wrapper.find('.watch-stream-heading h2').text()).toBe('Camera');
    expect(wrapper.props('primarySource')).toBe(primary);
    expect(wrapper.props('pipSource')).toBe(pip);
    expect(wrapper.emitted('toggle-pause')).toBeUndefined();
    expect(wrapper.emitted('remove-source')).toBeUndefined();
    wrapper.unmount();
  });

  it('disables camera configuration while recording but leaves track actions available', () => {
    // risk: recording-state safety — camera device/effect/quality changes must not reconfigure capture mid-session.
    const wrapper = mountCanvas({
      recording: true,
      watchSources: [makeSource('camera:usb', 'camera', 'Camera', { effects: { autoFrame: false, soften: 0, backgroundBlur: 0 } })],
    });

    expect((wrapper.get('[aria-label="Camera device"]').element as HTMLSelectElement).disabled).toBe(true);
    expect((wrapper.get('[aria-label="Video quality"]').element as HTMLSelectElement).disabled).toBe(true);
    expect((wrapper.get('.watch-effect-toggle').element as HTMLButtonElement).disabled).toBe(true);
    expect((wrapper.get('[aria-label="Appearance softening"]').element as HTMLSelectElement).disabled).toBe(true);
    expect((wrapper.get('[aria-label="Background blur"]').element as HTMLSelectElement).disabled).toBe(true);
    expect(wrapper.get('.watch-actions').text()).toContain('Pause track');
    wrapper.unmount();
  });

  it('pauses, resumes, and removes only the selected live screen, camera, mic, or system source', async() => {
    const sources = [
      makeSource('screen:window-7', 'screen', 'Window'),
      makeSource('camera:usb-2', 'camera', 'Camera'),
      makeSource('mic:usb-3', 'mic', 'Microphone'),
      makeSource('system:default', 'system', 'System audio'),
    ];
    const wrapper = mountCanvas({ watchSources: sources });

    for (const source of sources) {
      const row = wrapper.findAll('.watch-stream-row').find(item => item.text().includes(source.name))!;
      await row.trigger('click');
      let pauseButton = wrapper.findAll('.watch-action-button').find(button => button.text().includes('Pause track'))!;
      await pauseButton.trigger('click');
      expect(wrapper.emitted('toggle-pause')?.at(-1)?.[0]).toBe(source.id);

      const pausedSources = sources.map(item => item.id === source.id ? { ...item, state: 'paused' as const } : item);
      await wrapper.setProps({ watchSources: pausedSources });
      const resumeButton = wrapper.findAll('.watch-action-button').find(button => button.text().includes('Resume track'))!;
      expect(resumeButton.exists()).toBe(true);
      await resumeButton.trigger('click');
      expect(wrapper.emitted('toggle-pause')?.at(-1)?.[0]).toBe(source.id);

      const removeButton = wrapper.findAll('.watch-action-button').find(button => button.text().includes('Remove from stream'))!;
      await removeButton.trigger('click');
      expect(wrapper.emitted('remove-source')?.at(-1)?.[0]).toBe(source.id);
    }
    expect(wrapper.emitted('toggle-pause')).toHaveLength(sources.length * 2);
    expect(wrapper.emitted('remove-source')).toHaveLength(sources.length);
    wrapper.unmount();
  });

  it('keeps every mic and system source controllable in audio-only layout', async() => {
    const wrapper = mountCanvas({
      currentLayout: 'audioonly',
      audioOnlySources: 'Microphone + System audio',
      audioOnlySourceId: 'mic:primary',
      channels: [
        { id: 'mic:primary', type: 'mic', name: 'Microphone' },
        { id: 'system:loopback', type: 'system', name: 'System audio' },
      ],
    });

    for (const [id, name] of [['mic:primary', 'Microphone'], ['system:loopback', 'System audio']]) {
      await wrapper.find(`[aria-label="Pause ${name}"]`).trigger('click');
      expect(wrapper.emitted('toggle-pause')?.at(-1)?.[0]).toBe(id);
      await wrapper.find(`[aria-label="Remove ${name}"]`).trigger('click');
      expect(wrapper.emitted('remove-source')?.at(-1)?.[0]).toBe(id);
    }
    wrapper.unmount();
  });

  it('uses the exact assigned source ID for full-size preview controls', async() => {
    const wrapper = mountCanvas({
      currentLayout: 'screenonly',
      primarySource: { id: 'screen:display-4', type: 'screen', name: 'Display' },
      audioOnlySources: '',
      audioOnlySourceId: '',
    });

    await wrapper.find('[aria-label="Pause Display"]').trigger('click');
    await wrapper.find('[aria-label="Remove Display"]').trigger('click');
    expect(wrapper.emitted('toggle-pause')?.[0]?.[0]).toBe('screen:display-4');
    expect(wrapper.emitted('remove-source')?.[0]?.[0]).toBe('screen:display-4');
    wrapper.unmount();
  });
});
