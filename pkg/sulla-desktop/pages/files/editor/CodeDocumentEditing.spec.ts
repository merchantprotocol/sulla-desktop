// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

// Story: code and JSON files open and save without surprise rewrites; JSON Format is opt-in and keeps the
// file's line endings; a broken JSON file says which line is missing a comma.
// Asked: 2026-12-31 by Jonathon · Source: epic PR #5015 (code editors #5042 + review fix for CRLF Format).

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

import CodeEditingArea from './CodeEditingArea.vue';
import { CodeDocumentPresentation } from './CodeDocumentPresentation';
import { CodeDocumentValidator } from './CodeDocumentValidator';
import { JsonDocumentErrorExplainer } from './JsonDocumentErrorExplainer';

class CodeEditorSuite {
  private readonly wrappers:Array<{ unmount():void }> = [];

  mountJson(modelValue:string, filePath = 'Projects/demo/settings.json') {
    const host = document.createElement('div');
    document.body.append(host);
    const wrapper = mount(CodeEditingArea, { attachTo:host, props:{ modelValue, readOnly:false, live:null, filePath } });
    this.wrappers.push({ unmount:() => { wrapper.unmount(); host.remove(); } });
    return wrapper;
  }

  parserMessage(content:string):string {
    try { JSON.parse(content); return ''; } catch (error) { return (error as Error).message; }
  }

  lineEndingsIn(value:string):string[] { return Array.from(new Set(value.match(/\r\n|\r|\n/g) ?? [])); }

  unmountAll():void { this.wrappers.splice(0).forEach(wrapper => wrapper.unmount()); }
}

const suite = new CodeEditorSuite();

afterEach(() => suite.unmountAll());

describe('JSON Format keeps the file line endings', () => {
  // risk: data integrity — Format on a CRLF file writes CRLF on every line, never mixed endings.
  it('formats a CRLF JSON file with CRLF everywhere and keeps the final newline', () => {
    const source = '{"name":"demo",\r\n"items":[1,2],"nested":{"a":true}}\r\n';

    const formatted = new CodeDocumentPresentation().formatJson(source)!;

    expect(suite.lineEndingsIn(formatted)).toEqual(['\r\n']);
    expect(formatted.endsWith('}\r\n')).toBe(true);
    expect(JSON.parse(formatted)).toEqual(JSON.parse(source));
  });

  // risk: data integrity — the editor's LF-normalized text is formatted with the disk file's CRLF endings.
  it('uses the disk line endings when the editor text has already been normalized to LF', () => {
    const disk = '{"a":1,\r\n"b":2}\r\n';
    const editorText = disk.replace(/\r\n/g, '\n');

    const formatted = new CodeDocumentPresentation().formatJson(editorText, disk)!;

    expect(formatted).toBe('{\r\n  "a": 1,\r\n  "b": 2\r\n}\r\n');
  });

  // risk: data integrity — a mixed-ending file is never reformatted (it would silently change line endings).
  it('refuses to format a file that already has mixed line endings', () => {
    expect(new CodeDocumentPresentation().formatJson('{"a":1,\r\n"b":2}\n')).toBeNull();
  });

  // risk: data integrity — Format from the editor emits CRLF-only text for a CRLF file.
  it('the editor Format action emits CRLF-only JSON for a CRLF file', () => {
    const source = '{"a":1,\r\n"b":[true,false]}\r\n';
    const wrapper = suite.mountJson(source);

    (wrapper.vm as unknown as { formatDocument():void }).formatDocument();

    const emitted = wrapper.emitted('update:modelValue')?.at(-1)?.[0] as string;
    expect(suite.lineEndingsIn(emitted)).toEqual(['\r\n']);
    expect(JSON.parse(emitted)).toEqual({ a:1, b:[true, false] });
  });
});

describe('Opening and saving JSON without Format', () => {
  const sources = [
    { name:'compact LF JSON',               source:'{"a":1,"b":[1,2,3]}\n' },
    { name:'tab-indented CRLF JSON',        source:'{\r\n\t"a": 1,\r\n\t"b": "x"\r\n}\r\n' },
    { name:'JSON with no final newline',    source:'{\n    "deep": { "k": null }\n}' },
  ];

  // risk: data integrity — opening a JSON file and saving without clicking Format writes the same bytes.
  it.each(sources)('open + save of $name is byte-identical and nothing is emitted', async({ source }) => {
    const wrapper = suite.mountJson(source);

    await (wrapper.vm as unknown as { flushPendingSnapshot():Promise<void> }).flushPendingSnapshot();

    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(wrapper.props('modelValue')).toBe(source);
  });
});

describe('Missing-comma explanation', () => {
  // risk: data accuracy — the explanation names the line that needs the comma, not the line after it.
  it('names the line that is missing its comma', () => {
    const content = '{\n  "name": "demo",\n  "version": "1.0.0"\n  "private": true\n}\n';

    const explanation = new JsonDocumentErrorExplainer().explain(content, suite.parserMessage(content));

    expect(explanation.message).toBe('Line 3: a comma is missing after "version": "1.0.0". You can still save it.');
    expect(content.slice(0, explanation.missingCommaAt)).toBe('{\n  "name": "demo",\n  "version": "1.0.0"');
  });

  // risk: data accuracy — line numbers stay right in CRLF files.
  it('names the right line in a CRLF file', () => {
    const content = '{\r\n  "a": 1,\r\n  "b": 2\r\n  "c": 3\r\n}\r\n';

    const issue = new CodeDocumentValidator().validate(content, 'x.json')!;

    expect(issue.line).toBe(3);
    expect(issue.message).toContain('Line 3: a comma is missing after "b": 2.');
  });

  // risk: data accuracy — other syntax errors are not misreported as a missing comma.
  it('does not claim a missing comma for an unclosed string', () => {
    const content = '{\n  "a": "unterminated\n}\n';

    const explanation = new JsonDocumentErrorExplainer().explain(content, suite.parserMessage(content));

    expect(explanation.missingCommaAt).toBeUndefined();
    expect(explanation.message).toContain('this JSON has a syntax error');
  });
});
