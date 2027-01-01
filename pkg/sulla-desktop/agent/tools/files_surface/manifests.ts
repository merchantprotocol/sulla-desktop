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
    description: 'Open a hidden copy of the real Sulla Files document editor or spreadsheet for this task. Native popups and browser dialogs are blocked; confirm calls default to false unless confirm_default is set. The human never sees the surface or a new tab; edits save to Sulla Files and create real versions. Supply a Files path or file_id.',
    schemaDef: {
      path: { type: 'string', optional: true, description: 'Files-relative path or /mnt/sulla-files/... path to a document or spreadsheet.' },
      file_id: { type: 'string', optional: true, description: 'Accessible Sulla Files file id; supply this or path.' },
      viewport: { type: 'object', optional: true, properties: viewportProperties, description: 'Initial CSS viewport; defaults to 1440×900.' },
      confirm_default: { type: 'boolean', optional: true, description: 'Default result returned by window.confirm inside this surface; defaults to false. Confirm calls are logged for files_surface_dialogs.' },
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
    schemaDef: { ...surfaceField, selector: { type: 'string', optional: true }, x: { type: 'number', optional: true }, y: { type: 'number', optional: true }, click_count: { type: 'number', optional: true, description: '1 for a normal click (default), 2 for a double-click.' } },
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
    description: 'Press a key in this task’s hidden real Files editor with optional shift, meta (Cmd), ctrl, and alt modifiers. Cmd/Ctrl+C, X, and V use the private surface clipboard. Only editor shortcuts, private clipboard shortcuts, and modified arrows/backspace are allowed; other modifier shortcuts such as Cmd+R or Cmd+P are refused.',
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
    name: 'files_surface_set_value', category: 'files_surface',
    description: 'Set a select, color, date, or time control in this caller’s hidden Files editor and dispatch input and change events without opening a native popup. File inputs are refused.',
    schemaDef: { ...surfaceField, selector: { type: 'string', description: 'CSS selector for a select or input[type=color|date|time].' }, value: { type: 'string', description: 'Value to set before input and change are dispatched.' } },
    operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_dialogs', category: 'files_surface',
    description: 'Read the bounded log of alert, confirm, prompt, and print calls made inside this hidden Files surface, plus the current confirm_default. These calls never open native UI.',
    schemaDef: surfaceField, operationTypes: ['read'], executionTarget: 'desktop-local', sideEffect: 'read', loader: worker,
  },
  {
    name: 'files_surface_set_confirm_default', category: 'files_surface',
    description: 'Set the boolean result returned by window.confirm inside this caller’s hidden Files surface. The default is false; calls are recorded for files_surface_dialogs.',
    schemaDef: { ...surfaceField, confirm_default: { type: 'boolean', description: 'Value returned by subsequent confirm calls.' } },
    operationTypes: ['update'], executionTarget: 'desktop-local', sideEffect: 'write', loader: worker,
  },
  {
    name: 'files_surface_screenshot', category: 'files_surface',
    description: 'Capture a PNG screenshot of this caller’s hidden real Files editor. Saves it in the standard Desktop screenshot store and returns its screenshot reference (assetId, path, thumbnailPath, dimensions, bytes, mediaType, capturedAt); agents cannot choose an output path.',
    schemaDef: { ...surfaceField, viewport: { ...viewport, optional: true } },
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
