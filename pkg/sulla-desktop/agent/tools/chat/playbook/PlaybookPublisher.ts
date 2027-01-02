// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesHttpError, type FilesCallerContext } from '../../../files/containerClient';
import {
  ChatPlaybookArtifactGateway,
  HttpPlaybookFilesGateway,
  SharedPlaybookPaneGateway,
  type PlaybookArtifactGateway,
  type PlaybookFilesGateway,
  type PlaybookPaneGateway,
  type WrittenPlaybookFile,
} from './PlaybookGateways';
import { PlaybookProvenanceMarker } from './PlaybookProvenanceMarker';
import { PlaybookRenderer } from './PlaybookRenderer';
import { PlaybookSanitizerCheck } from './PlaybookSanitizerCheck';
import {
  PlaybookSpecValidator,
  type PlaybookStatus,
  type PublishPlaybookRawInput,
  type ValidatedPublishRequest,
} from './PlaybookSpecValidator';
import { PlaybookTargetLock, sharedPlaybookTargetLock } from './PlaybookTargetLock';

import type { ChatPaneShowResult } from '@pkg/main/chatPane/ChatPaneContracts';
import type { ChatArtifactRecord } from '@pkg/shared/chatArtifacts';

export interface PlaybookPublishContext {
  threadId:           string;
  executionThreadId?: string;
  toolCallId?:        string;
  filesContext:       FilesCallerContext;
}

export interface PlaybookPublishResult {
  destination:     'pane' | 'sidebar artifact';
  action:          string;
  name:            string;
  filesPath?:      string;
  fileId?:         string;
  fileVersionId?:  string;
  paneStatus?:     ChatPaneShowResult['status'];
  artifactId?:     string;
  artifactVersion?: number;
  previousVersion?: number;
  warnings:        string[];
  summaryText:     string;
}

/** Raised when an existing Playbook has been modified by the human and `acknowledgeHumanEdits` is not true. */
export class HumanEditedPlaybookError extends Error {
  constructor() {
    super('the human edited this Playbook; carry their changes into the spec, then republish with acknowledgeHumanEdits:true');
    this.name = 'HumanEditedPlaybookError';
  }
}

/**
 * In-process Playbook publisher matching the behavior of `publish-playbook.mjs`
 * plus concurrency serialization, CAS versioning, human-edit protection, and
 * clean recreation after deletion.
 */
export class PlaybookPublisher {
  private static readonly MAX_CONTENT_PAYLOAD_BYTES = 120_000;
  private static readonly MAX_SPEC_FILE_BYTES = 512_000;
  private static readonly PANE_REJECTION_RE = /unknown\s+(?:tool|command)|invalid\s+(?:input|argument|args|enum)|enum\s+(?:value|member)|unsupported\s+(?:tool|placement)|(?:invalid|unsupported|unknown|not supported).{0,80}placement|placement.{0,100}(?:invalid|unsupported|unknown|not supported|enum)/i;

  constructor(
    private readonly validator = new PlaybookSpecValidator(),
    private readonly renderer = new PlaybookRenderer(),
    private readonly provenance = new PlaybookProvenanceMarker(),
    private readonly sanitizer = new PlaybookSanitizerCheck(),
    private readonly lock: PlaybookTargetLock = sharedPlaybookTargetLock,
    private readonly filesGateway: PlaybookFilesGateway = new HttpPlaybookFilesGateway(),
    private readonly paneGateway: PlaybookPaneGateway = new SharedPlaybookPaneGateway(),
    private readonly artifactGateway: PlaybookArtifactGateway = new ChatPlaybookArtifactGateway(),
  ) {}

  async publish(rawInput: PublishPlaybookRawInput, context: PlaybookPublishContext): Promise<PlaybookPublishResult> {
    const threadId = context.threadId.trim();
    if (!threadId) {
      throw new Error('chat/publish_playbook must be called from a chat thread.');
    }
    if (context.executionThreadId && context.executionThreadId !== threadId) {
      throw new Error('chat/publish_playbook was refused for an execution identity bound to a different thread.');
    }

    const request = this.validator.validateRequest(rawInput);
    const rawSpec = await this.loadSpec(request, context.filesContext);
    const normalizedSpec = this.validator.validateSpec(rawSpec);

    const unsignedHtml = this.renderer.render(normalizedSpec, { doc: true, appTheme: true });
    const html = this.provenance.stamp(unsignedHtml);
    this.sanitizer.assertClean(html);

    const payloadBytes = Buffer.byteLength(JSON.stringify({ content: html }), 'utf8');
    if (payloadBytes > PlaybookPublisher.MAX_CONTENT_PAYLOAD_BYTES) {
      throw new Error(`Playbook is over ~120 KB (${ Math.round(payloadBytes / 1024) } KB); trim old Log lines or long tables.`);
    }

    const filename = this.projectFilename(request.name);
    const displayFilesPath = `Projects/${ request.project }/${ filename }`;
    const projectLockKey = `project:${ request.project.toLowerCase() }:${ filename.toLowerCase() }`;

    return this.lock.run(projectLockKey, async() => {
      const warnings: string[] = [];
      const writtenFile = await this.writeProjectFile(request, filename, displayFilesPath, html, context.filesContext, warnings);

      if (writtenFile) {
        const paneOutcome = await this.tryShowInPane(threadId, writtenFile, filename, request.focus === true, context.toolCallId, warnings);
        if (paneOutcome) {
          const lines = [
            `OK: showed Playbook "${ request.name }" via pane`,
            `destination: pane (${ paneOutcome.status })`,
            `filesPath: ${ displayFilesPath }`,
            `fileId: ${ writtenFile.fileId }`,
            `fileVersionId: ${ writtenFile.versionId }`,
          ];
          if (paneOutcome.status === 'recorded_not_visible') {
            lines.push('note: The owning chat is not currently open in a Sulla Desktop window; the pane item was recorded without stealing focus.');
          }
          for (const warning of warnings) lines.push(`warning: ${ warning }`);

          return {
            destination:   'pane',
            action:        'showed',
            name:          request.name,
            filesPath:     displayFilesPath,
            fileId:        writtenFile.fileId,
            fileVersionId: writtenFile.versionId,
            paneStatus:    paneOutcome.status,
            warnings,
            summaryText:   lines.join('\n'),
          };
        }
      }

      const threadLockKey = `thread:${ threadId }:${ request.name.toLowerCase() }`;
      return this.lock.run(threadLockKey, () => this.publishSidebarArtifact(
        threadId,
        request,
        html,
        writtenFile,
        writtenFile ? displayFilesPath : undefined,
        context.toolCallId,
        warnings,
      ));
    });
  }

  projectFilename(name: string): string {
    const title = name.replace(/^Playbook\s*[·:—-]\s*/i, '').trim() || name;
    return `Playbook · ${ title }.html`;
  }

  private async loadSpec(request: ValidatedPublishRequest, filesContext: FilesCallerContext): Promise<unknown> {
    if (request.spec !== undefined) return request.spec;
    const specPath = request.specFile!;
    const resolved = await this.filesGateway.resolvePath(specPath, filesContext);
    if (!resolved || resolved.kind !== 'file' || !resolved.fileId) {
      throw new Error(`Invalid field specFile: "${ specPath }" was not found as a file in Sulla Files.`);
    }
    const snapshot = await this.filesGateway.readFileText(resolved.fileId, filesContext);
    const bytes = Buffer.byteLength(snapshot.content, 'utf8');
    if (bytes > PlaybookPublisher.MAX_SPEC_FILE_BYTES) {
      throw new Error(`Playbook specFile "${ specPath }" is over the ~120 KB rendered size limit (${ Math.round(bytes / 1024) } KB raw JSON); trim old Log lines or long tables.`);
    }
    try {
      return JSON.parse(snapshot.content);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid field specFile: "${ specPath }" does not contain valid JSON (${ detail }).`);
    }
  }

  private async writeProjectFile(
    request: ValidatedPublishRequest,
    filename: string,
    displayFilesPath: string,
    html: string,
    filesContext: FilesCallerContext,
    warnings: string[],
  ): Promise<WrittenPlaybookFile | null> {
    const folderAbsolute = `/mnt/sulla-files/Projects/${ request.project }`;
    let folder;
    try {
      folder = await this.filesGateway.resolvePath(folderAbsolute, filesContext);
    } catch (error) {
      warnings.push(`Could not check project folder Projects/${ request.project } (${ this.errorMessage(error) }); continuing with the sidebar artifact.`);
      return null;
    }

    if (!folder) {
      warnings.push(`Project folder is missing; skipped ${ displayFilesPath }.`);
      return null;
    }
    if (folder.kind !== 'folder') {
      warnings.push(`Project path is not a folder; skipped ${ displayFilesPath }.`);
      return null;
    }

    const collectionRelativePath = folder.folderPath ? `${ folder.folderPath }/${ filename }` : filename;
    const fileAbsolute = `${ folderAbsolute }/${ filename }`;
    let existing = null;
    try {
      existing = await this.filesGateway.resolvePath(fileAbsolute, filesContext);
    } catch (error) {
      warnings.push(`Could not inspect existing ${ displayFilesPath } (${ this.errorMessage(error) }); continuing with the sidebar artifact.`);
      return null;
    }

    if (existing && existing.kind === 'folder') {
      throw new Error(`Cannot write Playbook to ${ displayFilesPath }: that path is an existing folder.`);
    }

    if (existing && existing.fileId) {
      const snapshot = await this.filesGateway.readFileText(existing.fileId, filesContext);
      if (!this.provenance.verify(snapshot.content) && !request.acknowledgeHumanEdits) {
        throw new HumanEditedPlaybookError();
      }
      try {
        return await this.filesGateway.writeHtmlFile({
          collectionId:      snapshot.collectionId,
          fileId:            snapshot.fileId,
          expectedVersionId: snapshot.versionId,
          path:              snapshot.path,
          content:           html,
          message:           `Publish Playbook "${ request.name }"`,
        }, filesContext);
      } catch (error) {
        if (this.isVersionConflict(error)) throw error;
        warnings.push(`Could not write the project Playbook file (${ this.errorMessage(error) }); continuing with the sidebar artifact.`);
        return null;
      }
    }

    try {
      return await this.filesGateway.writeHtmlFile({
        collectionId:  folder.collectionId,
        path:          collectionRelativePath,
        content:       html,
        reviveTrashed: true,
        message:       `Publish Playbook "${ request.name }"`,
      }, filesContext);
    } catch (error) {
      if (this.isVersionConflict(error)) throw error;
      warnings.push(`Could not write the project Playbook file (${ this.errorMessage(error) }); continuing with the sidebar artifact.`);
      return null;
    }
  }

  private async tryShowInPane(
    threadId: string,
    writtenFile: WrittenPlaybookFile,
    filename: string,
    reopenIfClosed: boolean,
    toolCallId: string | undefined,
    warnings: string[],
  ): Promise<Exclude<ChatPaneShowResult, { status: 'rejected' }> | null> {
    let result: ChatPaneShowResult;
    try {
      result = await this.paneGateway.showFile({
        threadId,
        fileId: writtenFile.fileId,
        path:   writtenFile.path,
        name:   filename,
        reopenIfClosed,
        toolCallId,
      });
    } catch (error) {
      const message = this.errorMessage(error);
      if (this.isPanePlacementRejection(message)) {
        warnings.push('Pane placement is unsupported by this app; falling back to the sidebar artifact.');
        return null;
      }
      throw new Error(`Showing Playbook in pane failed: ${ message }`);
    }

    if (result.status !== 'rejected') return result;

    if (this.isPanePlacementRejection(result.message)) {
      warnings.push('Pane placement is unsupported by this app; falling back to the sidebar artifact.');
      return null;
    }
    throw new Error(`Showing Playbook in pane failed: ${ result.message }`);
  }

  private async publishSidebarArtifact(
    threadId: string,
    request: ValidatedPublishRequest,
    html: string,
    writtenFile: WrittenPlaybookFile | null,
    displayFilesPath: string | undefined,
    toolCallId: string | undefined,
    warnings: string[],
  ): Promise<PlaybookPublishResult> {
    let action: string;
    let previousVersion: number | undefined;
    let artifact: ChatArtifactRecord;

    if (writtenFile) {
      const opened = await this.artifactGateway.openFile(threadId, writtenFile.fileId, request.focus, toolCallId);
      previousVersion = opened.artifact.version;
      artifact = await this.artifactGateway.update(threadId, opened.artifact.id, {
        content:         html,
        status:          request.status,
        expectedVersion: opened.artifact.version,
        author:          'agent',
        focus:           request.focus,
      });
      action = 'updated existing Files item';
    } else {
      const existing = await this.artifactGateway.find(threadId, request.name);
      if (existing && existing.kind !== 'html') {
        previousVersion = existing.version;
        const archiveName = `${ request.name } (old ${ existing.kind })`;
        const renamed = await this.artifactGateway.update(threadId, existing.id, {
          name:            archiveName,
          expectedVersion: existing.version,
          author:          'agent',
        });
        await this.artifactGateway.close(threadId, renamed.id, renamed.version);
        const created = await this.artifactGateway.create(threadId, {
          name:   request.name,
          kind:   'html',
          status: request.status,
          content: html,
          author: 'agent',
          focus:  true,
          toolCallId,
        });
        artifact = created.artifact;
        action = 'replaced old artifact with html';
      } else if (existing) {
        if (!this.provenance.verify(existing.content) && !request.acknowledgeHumanEdits) {
          throw new HumanEditedPlaybookError();
        }
        previousVersion = existing.version;
        artifact = await this.artifactGateway.update(threadId, existing.id, {
          content:         html,
          status:          request.status,
          expectedVersion: existing.version,
          author:          'agent',
          focus:           request.focus,
        });
        action = 'updated';
      } else {
        const created = await this.artifactGateway.create(threadId, {
          name:    request.name,
          kind:    'html',
          status:  request.status,
          content: html,
          author:  'agent',
          focus:   true,
          toolCallId,
        });
        artifact = created.artifact;
        action = 'created';
      }
    }

    if (artifact.filesRegistrationStatus === 'error') {
      warnings.push('Playbook saved in chat; Files registration is unavailable.');
    }

    const resolvedFilesPath = displayFilesPath ?? artifact.filesPath ?? undefined;
    const resolvedFileId = writtenFile?.fileId ?? artifact.filesFileId ?? undefined;
    const resolvedFileVersionId = writtenFile?.versionId ?? artifact.filesVersionId ?? undefined;
    const versionDetail = previousVersion ? ` (was v${ previousVersion })` : '';

    const lines = [
      `OK: ${ action } Playbook "${ request.name }"${ versionDetail } via sidebar artifact`,
      'destination: sidebar artifact',
      `artifactId: ${ artifact.id }`,
      `version: ${ artifact.version }`,
    ];
    if (resolvedFilesPath) lines.push(`filesPath: ${ resolvedFilesPath }`);
    if (resolvedFileId) lines.push(`fileId: ${ resolvedFileId }`);
    if (resolvedFileVersionId) lines.push(`fileVersionId: ${ resolvedFileVersionId }`);
    for (const warning of warnings) lines.push(`warning: ${ warning }`);

    return {
      destination:     'sidebar artifact',
      action,
      name:            request.name,
      filesPath:       resolvedFilesPath,
      fileId:          resolvedFileId,
      fileVersionId:   resolvedFileVersionId,
      artifactId:      artifact.id,
      artifactVersion: artifact.version,
      previousVersion,
      warnings,
      summaryText:     lines.join('\n'),
    };
  }

  private isPanePlacementRejection(message: string): boolean {
    return PlaybookPublisher.PANE_REJECTION_RE.test(message);
  }

  private isVersionConflict(error: unknown): boolean {
    if (error instanceof FilesHttpError && error.status === 409) return true;
    const msg = this.errorMessage(error);
    return /version conflict|expectedVersion/i.test(msg);
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

export type { PlaybookStatus };
