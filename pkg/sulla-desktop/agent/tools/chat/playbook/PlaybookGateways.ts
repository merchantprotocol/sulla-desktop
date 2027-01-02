// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesHttpError, filesContainerJson, type FilesCallerContext } from '../../../files/containerClient';

import type {
  ChatArtifactService,
  CreateArtifactInput,
  CreateArtifactResult,
  UpdateArtifactInput,
} from '../../../services/ChatArtifactService';
import type { ChatPaneShowPort, ChatPaneShowResult } from '@pkg/main/chatPane/ChatPaneContracts';
import type { ChatArtifactRecord } from '@pkg/shared/chatArtifacts';

export interface ResolvedPlaybookPath {
  collectionId: string;
  fileId?:      string;
  folderPath?:  string;
  kind:         'file' | 'folder';
}

export interface PlaybookFileSnapshot {
  fileId:       string;
  versionId:    string;
  collectionId: string;
  path:         string;
  content:      string;
}

export interface WritePlaybookFileInput {
  collectionId:       string;
  fileId?:            string;
  expectedVersionId?: string;
  reviveTrashed?:     boolean;
  path:               string;
  content:            string;
  message:            string;
}

export interface WrittenPlaybookFile {
  fileId:       string;
  versionId:    string;
  collectionId: string;
  path:         string;
}

export interface PlaybookFilesGateway {
  resolvePath(absolutePath: string, context: FilesCallerContext): Promise<ResolvedPlaybookPath | null>;
  readFileText(fileId: string, context: FilesCallerContext): Promise<PlaybookFileSnapshot>;
  writeHtmlFile(input: WritePlaybookFileInput, context: FilesCallerContext): Promise<WrittenPlaybookFile>;
}

export interface ShowPlaybookInPaneInput {
  threadId:    string;
  fileId:      string;
  path:        string;
  name:        string;
  reopenIfClosed?: boolean;
  toolCallId?: string;
}

export interface PlaybookPaneGateway {
  showFile(input: ShowPlaybookInPaneInput): Promise<ChatPaneShowResult>;
}

export interface PlaybookArtifactGateway {
  find(threadId: string, idOrName: string): Promise<ChatArtifactRecord | null>;
  openFile(threadId: string, fileId: string, focus: boolean, toolCallId?: string): Promise<CreateArtifactResult>;
  create(threadId: string, input: CreateArtifactInput): Promise<CreateArtifactResult>;
  update(threadId: string, idOrName: string, input: UpdateArtifactInput): Promise<ChatArtifactRecord>;
  close(threadId: string, idOrName: string, expectedVersion?: number): Promise<ChatArtifactRecord>;
}

/** In-process Sulla Files gateway using the trusted local capability-token client. */
export class HttpPlaybookFilesGateway implements PlaybookFilesGateway {
  constructor(
    private readonly requestJson: typeof filesContainerJson = filesContainerJson,
  ) {}

  async resolvePath(absolutePath: string, context: FilesCallerContext): Promise<ResolvedPlaybookPath | null> {
    try {
      return await this.requestJson<ResolvedPlaybookPath>(
        `/v1/files/resolve?path=${ encodeURIComponent(absolutePath) }`,
        context,
      );
    } catch (error) {
      if (this.isNotFound(error)) return null;
      throw error;
    }
  }

  async readFileText(fileId: string, context: FilesCallerContext): Promise<PlaybookFileSnapshot> {
    const result = await this.requestJson<{
      file:           { id: string; collection_id: string; path: string; current_version_id: string };
      version?:       { id?: string };
      content_base64: string;
    }>(`/v1/agent-files/${ encodeURIComponent(fileId) }`, context);

    if (!result?.file || typeof result.content_base64 !== 'string') {
      throw new Error(`Sulla Files returned an incomplete file snapshot for ${ fileId }.`);
    }

    return {
      fileId:       result.file.id,
      versionId:    result.version?.id || result.file.current_version_id,
      collectionId: result.file.collection_id,
      path:         result.file.path,
      content:      Buffer.from(result.content_base64, 'base64').toString('utf8'),
    };
  }

  async writeHtmlFile(input: WritePlaybookFileInput, context: FilesCallerContext): Promise<WrittenPlaybookFile> {
    const body: Record<string, unknown> = {
      collectionId: input.collectionId,
      path:         input.path,
      content:      input.content,
      mime:         'text/html; charset=utf-8',
      message:      input.message,
    };
    if (input.fileId) body.fileId = input.fileId;
    if (input.expectedVersionId) body.expectedVersionId = input.expectedVersionId;
    if (input.reviveTrashed) body.reviveTrashed = true;

    const written = await this.requestJson<Partial<WrittenPlaybookFile>>('/v1/agent-files', context, {
      method: 'POST',
      body:   JSON.stringify(body),
    });

    if (!written?.fileId || !written.versionId || !written.collectionId || !written.path) {
      throw new Error('Sulla Files returned an incomplete response while saving the Playbook.');
    }

    return written as WrittenPlaybookFile;
  }

  private isNotFound(error: unknown): boolean {
    if (error instanceof FilesHttpError && error.status === 404) return true;
    return error instanceof Error && /not found/i.test(error.message);
  }
}

/** In-process chat pane gateway wired to the shared chip-recording pane router. */
export class SharedPlaybookPaneGateway implements PlaybookPaneGateway {
  constructor(
    private readonly loadRouter: () => Promise<ChatPaneShowPort> = SharedPlaybookPaneGateway.defaultRouter,
  ) {}

  async showFile(input: ShowPlaybookInPaneInput): Promise<ChatPaneShowResult> {
    const router = await this.loadRouter();
    return router.show({
      callerThreadId: input.threadId,
      scope:          'ancestry',
      ...(input.reopenIfClosed ? { reopenIfClosed: true } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      item:           {
        kind:   'file',
        fileId: input.fileId,
        path:   input.path,
        name:   input.name,
      },
    });
  }

  private static async defaultRouter(): Promise<ChatPaneShowPort> {
    return (await import('@pkg/main/chatPaneChips/ChatPaneChipsFactory')).ChatPaneChipsFactory.sharedShowPort();
  }
}

/** In-process chat artifact gateway wrapping ChatArtifactService. */
export class ChatPlaybookArtifactGateway implements PlaybookArtifactGateway {
  constructor(
    private readonly loadService: () => Promise<ChatArtifactService> = ChatPlaybookArtifactGateway.defaultService,
  ) {}

  async find(threadId: string, idOrName: string): Promise<ChatArtifactRecord | null> {
    const service = await this.loadService();
    try {
      return await service.get(threadId, idOrName);
    } catch (error) {
      if (error instanceof Error && /not found/i.test(error.message)) return null;
      throw error;
    }
  }

  async openFile(threadId: string, fileId: string, focus: boolean, toolCallId?: string): Promise<CreateArtifactResult> {
    const service = await this.loadService();
    return service.openFile(threadId, fileId, focus, toolCallId);
  }

  async create(threadId: string, input: CreateArtifactInput): Promise<CreateArtifactResult> {
    const service = await this.loadService();
    return service.create(threadId, input);
  }

  async update(threadId: string, idOrName: string, input: UpdateArtifactInput): Promise<ChatArtifactRecord> {
    const service = await this.loadService();
    return service.update(threadId, idOrName, input);
  }

  async close(threadId: string, idOrName: string, expectedVersion?: number): Promise<ChatArtifactRecord> {
    const service = await this.loadService();
    return service.close(threadId, idOrName, expectedVersion, 'agent');
  }

  private static async defaultService(): Promise<ChatArtifactService> {
    return (await import('../../../services/ChatArtifactService')).getChatArtifactService();
  }
}
