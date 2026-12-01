// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Shared tool contracts: schema, metadata, response and registration types used by BaseTool.
import type { ToolResult } from '../types';

import type { BaseTool } from './base';

export type ToolOperation = 'read' | 'create' | 'update' | 'delete' | 'execute';

export interface ToolMetadata extends Record<string, unknown> {
  category:          string;
  requiresApproval?: boolean;
  isReadOnly?:       boolean;
  operationTypes?:   ToolOperation[];
}

type FieldType = 'string' | 'number' | 'boolean' | 'enum' | 'array' | 'object' | 'any';

export interface FieldSchema {
  type:         FieldType;
  enum?:        string[];
  items?:       FieldSchema;
  properties?:  Record<string, FieldSchema>;
  description?: string;
  default?:     unknown;
  optional?:    boolean;
  nullable?:    boolean;
}

export type InputSchemaDef = Record<string, FieldSchema>;

export interface ToolResponse {
  successBoolean: boolean;
  responseString: string;
  errorCode?:     ToolResult['errorCode'];
  /** Optional readable failure text; BaseTool passes it through as ToolResult.error for the caller. */
  error?:         string;
  /** Optional structured payload; BaseTool exposes it without double encoding. */
  result?: unknown;
}

export interface ToolRegistration {
  name:            string;
  description:     string;
  category:        string;
  schemaDef?:      InputSchemaDef;
  workerClass:     new () => BaseTool;
  operationTypes?: ToolOperation[];
}
