// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FieldSchema } from '../base';
import type { ToolManifest } from '../registry';

const surfaceId: FieldSchema = { type: 'string', description: 'surface_id returned by files_surface_open' };
const viewportProperties: Record<string, FieldSchema> = {
  width: { type: 'number', description: 'Integer CSS pixels from 320 through 3840.' },
  height: { type: 'number', description: 'Integer CSS pixels from 320 through 2160.' },
};
const viewport: FieldSchema = { type: 'object', properties: viewportProperties, description: 'Persistent editor viewport in CSS pixels.' };
const surfaceField: Record<string, FieldSchema> = { surface_id: surfaceId };
const worker = () => import('./worker');

/** Tool surface for driving the real Sulla Files document and spreadsheet editors off-screen. */
export const filesSurfaceToolManifests: ToolManifest[] = [
  {
    name: 'files_surface_open', category: 'files_surface',
    description: 'Open a hidden copy of the real Sulla Files document editor or spreadsheet for this caller. The human never sees the surface or a new tab; edits save to Sulla Files and create real versions. Supply a Files path or file_id.',
    schemaDef: {
      path: { type: 'string', optional: true, description: 'Files-relative path or /mnt/sulla-files/... path to a document or spreadsheet.' },
      file_id: { type: 'string', optional: true, description: 'Accessible Sulla Files file id; supply this or path.' },
      viewport: { type: 'object', optional: true, properties: viewportProperties, description: 'Initial CSS viewport; defaults to 1440×900.' },
    },
    operationTypes: ['create'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_list', category: 'files_surface',
    description: 'List only this caller’s open hidden real-Files editor surfaces. Does not change or show the human’s tabs.',
    schemaDef: {}, operationTypes: ['read'], executionTarget: 'desktop-local', sideEffect: 'read', loader: worker,
  },
  {
    name: 'files_surface_read', category: 'files_surface',
    description: 'Read the title, visible text, focused element, and visible controls from this caller’s hidden real Files editor.',
    schemaDef: surfaceField, operationTypes: ['read'], executionTarget: 'desktop-local', sideEffect: 'read', loader: worker,
  },
  {
    name: 'files_surface_click', category: 'files_surface',
    description: 'Click a CSS selector or viewport x/y position in this caller’s hidden real Files editor. The human never sees the surface.',
    schemaDef: { ...surfaceField, selector: { type: 'string', optional: true }, x: { type: 'number', optional: true }, y: { type: 'number', optional: true } },
    operationTypes: ['execute'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_hover', category: 'files_surface',
    description: 'Hover a CSS selector or viewport x/y position in this caller’s hidden real Files editor without clicking or changing the human’s screen.',
    schemaDef: { ...surfaceField, selector: { type: 'string', optional: true }, x: { type: 'number', optional: true }, y: { type: 'number', optional: true } },
    operationTypes: ['execute'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_type', category: 'files_surface',
    description: 'Type text into the focused element in this caller’s hidden real Files editor. Newlines are sent as Enter keys, so editor shortcuts and list conversion work.',
    schemaDef: { ...surfaceField, text: { type: 'string', description: 'Text to type; may include newlines.' } },
    operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_press', category: 'files_surface',
    description: 'Press a key in this caller’s hidden real Files editor with optional shift, meta (Cmd), ctrl, and alt modifiers. Cmd/Ctrl+C, X, and V use the private surface clipboard.',
    schemaDef: {
      ...surfaceField,
      key: { type: 'string', description: 'Enter, Tab, Shift+Tab (key=Tab and shift=true), Escape, Backspace, arrows, or a shortcut letter.' },
      shift: { type: 'boolean', optional: true }, meta: { type: 'boolean', optional: true },
      ctrl: { type: 'boolean', optional: true }, alt: { type: 'boolean', optional: true },
    },
    operationTypes: ['execute'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_copy', category: 'files_surface',
    description: 'Dispatch a synthetic copy event to the focused editor element and store its clipboardData in this surface’s private buffer, never the human’s system clipboard.',
    schemaDef: surfaceField, operationTypes: ['read'], executionTarget: 'desktop-local', sideEffect: 'read', loader: worker,
  },
  {
    name: 'files_surface_cut', category: 'files_surface',
    description: 'Dispatch a synthetic cut event to the focused editor element and store its clipboardData in this surface’s private buffer, never the human’s system clipboard.',
    schemaDef: surfaceField, operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_paste', category: 'files_surface',
    description: 'Dispatch a paste event using this surface’s private clipboard buffer. It never reads or changes the human’s system clipboard.',
    schemaDef: surfaceField, operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_clipboard_set', category: 'files_surface',
    description: 'Seed this hidden Files surface’s private clipboard with MIME-type-to-text values; the human’s system clipboard is untouched.',
    schemaDef: { ...surfaceField, data: { type: 'object', description: 'Clipboard MIME types mapped to string values, for example {"text/plain":"sample"}.' } },
    operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_clipboard_get', category: 'files_surface',
    description: 'Read this hidden Files surface’s private clipboard buffer without reading the human’s system clipboard.',
    schemaDef: surfaceField, operationTypes: ['read'], executionTarget: 'desktop-local', sideEffect: 'read', loader: worker,
  },
  {
    name: 'files_surface_screenshot', category: 'files_surface',
    description: 'Capture a PNG screenshot of this caller’s hidden real Files editor. The optional viewport persists for later interactions; defaults to 1440×900. Returns the file path and exact dimensions.',
    schemaDef: { ...surfaceField, viewport: { ...viewport, optional: true }, path: { type: 'string', optional: true, description: 'Optional output path; otherwise writes a PNG to the OS temporary directory.' } },
    operationTypes: ['read'], executionTarget: 'desktop-local', sideEffect: 'read', loader: worker,
  },
  {
    name: 'files_surface_set_viewport', category: 'files_surface',
    description: 'Set the persistent CSS viewport for this caller’s hidden real Files editor. Supported dimensions are 320–3840 wide by 320–2160 high.',
    schemaDef: { ...surfaceField, width: { type: 'number' }, height: { type: 'number' } },
    operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_close', category: 'files_surface',
    description: 'Close this caller’s hidden real Files editor surface. Another caller cannot close or operate it.',
    schemaDef: surfaceField, operationTypes: ['delete'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
];
