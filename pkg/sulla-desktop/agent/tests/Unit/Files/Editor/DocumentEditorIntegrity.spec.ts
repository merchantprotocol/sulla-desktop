// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import { DocumentLineEndings } from '../../../../../pages/files/editor/DocumentLineEndings';
import { DocumentTextDecoder } from '../../../../../pages/files/editor/DocumentTextDecoder';
import { DocumentTextEditingPolicy } from '../../../../../pages/files/editor/DocumentTextEditingPolicy';
import { documentEditorTypeIdForPath } from '../../../../../pages/files/editor/editorTypes';
import TextEditingArea from '../../../../../pages/files/editor/TextEditingArea.vue';

describe('document byte integrity', () => {
  // risk: data loss — a valid UTF-8 BOM must remain in the exact text passed back for saving.
  it('preserves a UTF-8 BOM while decoding valid text', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x6f, 0x6b]);
    const decoded = new DocumentTextDecoder().decode(bytes);

    expect(decoded).toEqual({ text: '\uFEFFok', validUtf8: true });
  });

  // risk: data loss — lossy UTF-8 fallback must be marked read-only/source-only.
  it('marks invalid UTF-8 as invalid and renders source-only text as read-only', () => {
    const decoded = new DocumentTextDecoder().decode(new Uint8Array([0x61, 0xff, 0x62]));
    const policy = new DocumentTextEditingPolicy();
    const sourceOnly = policy.shouldUseSourceOnly(decoded.text,decoded.validUtf8,false);
    const readOnly = policy.isReadOnly(decoded.text,{validUtf8:decoded.validUtf8,mixedLineEndings:false,liveEditingBlocked:false});
    const wrapper = mount(TextEditingArea, { props: { modelValue: decoded.text, readOnly, sourceOnly } });

    expect(decoded.validUtf8).toBe(false);
    expect(sourceOnly).toBe(true);
    expect(wrapper.get('textarea').element.readOnly).toBe(true);
    expect(wrapper.get('textarea').element.value).toBe('a\uFFFDb');
    wrapper.unmount();
  });

  // risk: data loss — CRLF must round-trip, while mixed line endings remain unchanged and read-only.
  it('normalizes uniform CRLF only inside the editor and preserves mixed source verbatim', () => {
    const endings = new DocumentLineEndings();
    const crlf = '\uFEFFfirst\r\nsecond\r\n';
    const uniformInfo = endings.inspect(crlf);
    const lf = 'first\nsecond\n';
    const mixed = 'first\r\nsecond\nthird';
    const mixedInfo = endings.inspect(mixed);
    const policy = new DocumentTextEditingPolicy();
    const wrapper = mount(TextEditingArea, { props: {
      modelValue: mixed,
      readOnly: policy.isReadOnly(mixed,{validUtf8:true,mixedLineEndings:mixedInfo.mixed,liveEditingBlocked:false}),
      sourceOnly: policy.shouldUseSourceOnly(mixed,true,mixedInfo.mixed),
    } });

    expect(uniformInfo).toEqual({ separator: '\r\n', mixed: false, hasLineBreak: true });
    expect(endings.toSource(endings.toEditor(crlf, uniformInfo), uniformInfo)).toBe(crlf);
    expect(endings.toSource(endings.toEditor(lf),endings.inspect(lf))).toBe(lf);
    expect(mixedInfo.mixed).toBe(true);
    expect(endings.toEditor(mixed, mixedInfo)).toBe(mixed);
    expect(endings.toSource(mixed, mixedInfo)).toBe(mixed);
    expect(wrapper.get('textarea').element.readOnly).toBe(true);
    expect(wrapper.props('modelValue')).toBe(mixed);
    // HTMLTextAreaElement normalizes CRLF on its value property; the Vue source stays byte-for-byte intact.
    expect(wrapper.get('textarea').element.value).toBe(mixed.replace(/\r\n/g, '\n'));
    wrapper.unmount();
  });

  // Story: Jonathon can edit a CRLF .txt file without silently changing its line-ending codec.
  // Asked: 2027-01-01 · Source: PR #5111 (R2-08).
  // Catches: TextEditingArea emitting LF after a normal edit to a CRLF source.
  it('emits CRLF after editing a CRLF text file', async() => {
    const wrapper = mount(TextEditingArea, { props: { modelValue: 'A\r\nB\r\n', readOnly:false } });
    const content = wrapper.get('.cm-content').element as HTMLElement;
    content.dispatchEvent(new KeyboardEvent('keydown', { key:'End', bubbles:true }));
    content.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', bubbles:true }));
    await wrapper.vm.$nextTick();
    const emitted = wrapper.emitted('update:modelValue')?.at(-1)?.[0] as string | undefined;
    expect(emitted).toContain('A\r\nB\r\n');
    if (emitted) expect(emitted.match(/\r\n|\n/g)?.every(separator => separator === '\r\n')).toBe(true);
    wrapper.unmount();
  });

  // risk: data loss / responsiveness — the 8 MiB cap is byte-based and inclusive at the boundary.
  it('allows exactly 8 MiB but routes larger text to read-only mode', () => {
    const policy = new DocumentTextEditingPolicy();
    const atLimit = 'x'.repeat(DocumentTextEditingPolicy.liveByteLimit);

    expect(policy.isOverLiveLimit(atLimit)).toBe(false);
    expect(policy.shouldUseSourceOnly(atLimit,true,false)).toBe(false);
    expect(policy.isReadOnly(atLimit,{validUtf8:true,mixedLineEndings:false,liveEditingBlocked:false,canEdit:true})).toBe(false);
    expect(policy.isOverLiveLimit(`${ atLimit }x`)).toBe(true);
    expect(policy.shouldUseSourceOnly(`${ atLimit }x`,true,false)).toBe(true);
    expect(policy.isReadOnly(`${ atLimit }x`,{validUtf8:true,mixedLineEndings:false,liveEditingBlocked:false})).toBe(true);
    expect(policy.shouldUseSourceOnly('invalid',false,false)).toBe(true);
    expect(policy.isReadOnly('mixed',{validUtf8:true,mixedLineEndings:true,liveEditingBlocked:false})).toBe(true);
    expect(policy.isReadOnly('blocked',{validUtf8:true,mixedLineEndings:false,liveEditingBlocked:true})).toBe(true);
    expect(policy.isReadOnly('protected',{validUtf8:true,mixedLineEndings:false,liveEditingBlocked:false,canEdit:false})).toBe(true);
  });

  // risk: data integrity — editor routing must match each supported text extension.
  it.each([
    ['notes.txt', 'text'],
    ['plan.sulla', 'markdown'],
    ['readme.md', 'markdown'],
  ] as const)('routes %s to the %s editor', (path, expected) => {
    expect(documentEditorTypeIdForPath(path)).toBe(expected);
  });
});
