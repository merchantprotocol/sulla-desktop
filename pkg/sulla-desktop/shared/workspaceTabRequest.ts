// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DURABLE_FILE_ID_PATTERN } from './filesReferences';

export interface WorkspaceFile {
  fileId:        string;
  path:          string;
  collectionId?: string;
}

export interface WorkspaceDocumentFile extends WorkspaceFile {
  reloadNonce?: number;
}

export type WorkspaceFilesSection = 'files' | 'detail' | 'versions' | 'share-review';
export type WorkspaceChatPromptMode = 'new-chat' | 'prefill';

export interface WorkspaceFilesNavigation {
  path:          string;
  section:       WorkspaceFilesSection;
  collectionId?: string;
  fileId?:       string;
  versionId?:    string;
}

export type WorkspaceTabRequest =
  | { mode: 'paper'; documentFile: WorkspaceDocumentFile }
  | { mode: 'files'; title: string; filesNavigation: WorkspaceFilesNavigation }
  | { mode: 'browser'; url: string; title?: string; reuseExisting?: boolean }
  | { mode: 'artifact'; artifactId: string; title?: string }
  | { mode: 'chat'; title?: string; initialAgentId?: string; initialPrompt?: string; initialPromptMode?: WorkspaceChatPromptMode };

/** Validates and normalizes cross-process workspace tab open requests. */
export class WorkspaceTabRequestValidator {
  static readonly MAX_INITIAL_PROMPT_CHARS = 4000;
  static readonly MAX_ARTIFACT_ID_CHARS = 256;

  private static readonly VALID_FILE_REFERENCE_SECTIONS: readonly ('detail' | 'versions' | 'share-review')[] = ['detail', 'versions', 'share-review'];
  private static readonly VALID_PROMPT_MODES: readonly WorkspaceChatPromptMode[] = ['new-chat', 'prefill'];
  private static readonly CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

  static validate(input: unknown): WorkspaceTabRequest {
    if (!input || typeof input !== 'object') {
      throw new Error('Invalid workspace tab request');
    }

    const candidate = input as Record<string, unknown>;
    switch (candidate.mode) {
      case 'paper':
        return WorkspaceTabRequestValidator.validatePaper(candidate);
      case 'files':
        return WorkspaceTabRequestValidator.validateFiles(candidate);
      case 'browser':
        return WorkspaceTabRequestValidator.validateBrowser(candidate);
      case 'artifact':
        return WorkspaceTabRequestValidator.validateArtifact(candidate);
      case 'chat':
        return WorkspaceTabRequestValidator.validateChat(candidate);
      default:
        throw new Error('Invalid workspace tab request');
    }
  }

  private static validatePaper(candidate: Record<string, unknown>): Extract<WorkspaceTabRequest, { mode: 'paper' }> {
    const file = candidate.documentFile;
    if (!file || typeof file !== 'object') throw new Error('Invalid workspace tab request');

    const { fileId, path, collectionId, reloadNonce } = file as Record<string, unknown>;
    if (typeof fileId !== 'string' || !fileId || typeof path !== 'string' || !path) {
      throw new Error('Invalid workspace tab request');
    }
    if (collectionId !== undefined && typeof collectionId !== 'string') {
      throw new Error('Invalid workspace tab request');
    }
    if (reloadNonce !== undefined && (typeof reloadNonce !== 'number' || !Number.isFinite(reloadNonce))) {
      throw new Error('Invalid workspace tab request: reloadNonce must be a finite number');
    }

    return {
      mode:         'paper',
      documentFile: {
        fileId,
        path,
        collectionId: typeof collectionId === 'string' ? collectionId : undefined,
        ...(reloadNonce !== undefined ? { reloadNonce } : {}),
      },
    };
  }

  private static validateFiles(candidate: Record<string, unknown>): Extract<WorkspaceTabRequest, { mode: 'files' }> {
    const nav = candidate.filesNavigation;
    if (!nav || typeof nav !== 'object' || typeof candidate.title !== 'string') {
      throw new Error('Invalid workspace tab request');
    }

    const { fileId, path, collectionId, section, versionId } = nav as Record<string, unknown>;
    if (collectionId !== undefined && typeof collectionId !== 'string') {
      throw new Error('Invalid workspace tab request');
    }

    if (section === 'files') {
      return WorkspaceTabRequestValidator.validateFilesFolder(candidate.title, path, collectionId, fileId, versionId);
    }

    if (typeof fileId !== 'string' || !fileId || typeof path !== 'string' || !path) {
      throw new Error('Invalid workspace tab request');
    }
    if (!DURABLE_FILE_ID_PATTERN.test(fileId)
      || typeof section !== 'string'
      || !WorkspaceTabRequestValidator.VALID_FILE_REFERENCE_SECTIONS.includes(section as 'detail' | 'versions' | 'share-review')
      || (versionId !== undefined && (typeof versionId !== 'string' || !DURABLE_FILE_ID_PATTERN.test(versionId)))) {
      throw new Error('Invalid Files reference');
    }

    return {
      mode:            'files',
      title:           candidate.title,
      filesNavigation: {
        fileId,
        path,
        collectionId: typeof collectionId === 'string' ? collectionId : undefined,
        section:      section as WorkspaceFilesSection,
        ...(versionId === undefined ? {} : { versionId }),
      },
    };
  }

  private static validateFilesFolder(
    title: string,
    path: unknown,
    collectionId: string | undefined,
    fileId: unknown,
    versionId: unknown,
  ): Extract<WorkspaceTabRequest, { mode: 'files' }> {
    if (typeof path !== 'string') {
      throw new Error('Invalid workspace tab request');
    }
    if (versionId !== undefined) {
      throw new Error('Invalid Files reference');
    }
    if (fileId !== undefined && (typeof fileId !== 'string' || !DURABLE_FILE_ID_PATTERN.test(fileId))) {
      throw new Error('Invalid Files reference');
    }
    if (!WorkspaceTabRequestValidator.isValidFolderPath(path)) {
      throw new Error('Invalid Files reference');
    }

    return {
      mode:            'files',
      title,
      filesNavigation: {
        path,
        section: 'files',
        ...(typeof collectionId === 'string' ? { collectionId } : {}),
        ...(typeof fileId === 'string' ? { fileId } : {}),
      },
    };
  }

  private static isValidFolderPath(path: string): boolean {
    if (path === '') return true;
    if (WorkspaceTabRequestValidator.CONTROL_CHAR_RE.test(path)) return false;
    if (path.includes('\\') || path.startsWith('/') || path.endsWith('/')) return false;

    return path.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
  }

  private static validateBrowser(candidate: Record<string, unknown>): Extract<WorkspaceTabRequest, { mode: 'browser' }> {
    if (typeof candidate.url !== 'string' || !candidate.url.trim()) {
      throw new Error('Invalid workspace tab request: browser URL is required');
    }

    let parsed: URL;
    try {
      parsed = new URL(candidate.url.trim());
    } catch {
      throw new Error('Invalid workspace tab request: browser URL is malformed');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Invalid workspace tab request: browser URL scheme ${ parsed.protocol } is not allowed`);
    }

    if (candidate.title !== undefined && typeof candidate.title !== 'string') {
      throw new Error('Invalid workspace tab request: browser title must be a string');
    }
    if (candidate.reuseExisting !== undefined && typeof candidate.reuseExisting !== 'boolean') {
      throw new Error('Invalid workspace tab request: reuseExisting must be a boolean');
    }

    return {
      mode: 'browser',
      url:  parsed.toString(),
      ...(candidate.title !== undefined ? { title: candidate.title } : {}),
      ...(candidate.reuseExisting !== undefined ? { reuseExisting: candidate.reuseExisting } : {}),
    };
  }

  private static validateArtifact(candidate: Record<string, unknown>): Extract<WorkspaceTabRequest, { mode: 'artifact' }> {
    if (typeof candidate.artifactId !== 'string') {
      throw new Error('Invalid workspace tab request: artifactId is required');
    }
    const artifactId = candidate.artifactId.trim();
    if (!artifactId || artifactId.length > WorkspaceTabRequestValidator.MAX_ARTIFACT_ID_CHARS) {
      throw new Error('Invalid workspace tab request: artifactId is invalid');
    }
    if (candidate.title !== undefined && typeof candidate.title !== 'string') {
      throw new Error('Invalid workspace tab request: artifact title must be a string');
    }

    return {
      mode: 'artifact',
      artifactId,
      ...(candidate.title !== undefined ? { title: candidate.title } : {}),
    };
  }

  private static validateChat(candidate: Record<string, unknown>): Extract<WorkspaceTabRequest, { mode: 'chat' }> {
    if (candidate.title !== undefined && typeof candidate.title !== 'string') {
      throw new Error('Invalid workspace tab request: chat title must be a string');
    }

    let initialAgentId: string | undefined;
    if (candidate.initialAgentId !== undefined) {
      if (typeof candidate.initialAgentId !== 'string' || !candidate.initialAgentId.trim()) {
        throw new Error('Invalid workspace tab request: initialAgentId must be a non-empty string');
      }
      initialAgentId = candidate.initialAgentId.trim();
    }

    let initialPrompt: string | undefined;
    if (candidate.initialPrompt !== undefined) {
      if (typeof candidate.initialPrompt !== 'string') {
        throw new Error('Invalid workspace tab request: initialPrompt must be a string');
      }
      const trimmedPrompt = candidate.initialPrompt.trim();
      if (!trimmedPrompt || candidate.initialPrompt.length > WorkspaceTabRequestValidator.MAX_INITIAL_PROMPT_CHARS) {
        throw new Error(`Invalid workspace tab request: initialPrompt must be 1-${ WorkspaceTabRequestValidator.MAX_INITIAL_PROMPT_CHARS } characters`);
      }
      initialPrompt = candidate.initialPrompt;
    }

    let initialPromptMode: WorkspaceChatPromptMode | undefined;
    if (candidate.initialPromptMode !== undefined) {
      if (typeof candidate.initialPromptMode !== 'string'
        || !WorkspaceTabRequestValidator.VALID_PROMPT_MODES.includes(candidate.initialPromptMode as WorkspaceChatPromptMode)) {
        throw new Error('Invalid workspace tab request: initialPromptMode must be new-chat or prefill');
      }
      initialPromptMode = candidate.initialPromptMode as WorkspaceChatPromptMode;
    }

    return {
      mode: 'chat',
      ...(candidate.title !== undefined ? { title: candidate.title } : {}),
      ...(initialAgentId !== undefined ? { initialAgentId } : {}),
      ...(initialPrompt !== undefined ? { initialPrompt } : {}),
      ...(initialPromptMode !== undefined ? { initialPromptMode } : {}),
    };
  }
}
