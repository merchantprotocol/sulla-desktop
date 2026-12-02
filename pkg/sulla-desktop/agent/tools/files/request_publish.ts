// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesTool } from './common';
import { decisionService } from '../../services/DecisionService';
import { PublishApprovalCoordinator } from './PublishApprovalCoordinator';
import type { PublishApprovalRouter } from './PublishApprovalRouter';
import { PublishApprovalPayloadBuilder } from './PublishApprovalPayloadBuilder';
import { CODING_MANAGER_PROMPT_PATH } from '../../services/CanonicalCodingManagerPromptReader';
import { toolRuntime } from '../toolRuntime';
import type { ToolResponse } from '../base';
import type { DecisionService } from '../../services/DecisionService';

export class FilesRequestPublishWorker extends FilesTool {
  constructor(
    private readonly approvalCoordinator: PublishApprovalCoordinator = toolRuntime.publishApprovalCoordinator,
    private readonly decisions: Pick<DecisionService, 'pendingApprovalForPayload' | 'request'> = decisionService,
    private readonly router: PublishApprovalRouter = toolRuntime.publishApprovalRouter,
    private readonly payloadBuilder: PublishApprovalPayloadBuilder = new PublishApprovalPayloadBuilder(),
  ) {
    super();
    this.approvalCoordinator.start();
  }
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    if (!input.file_id || !input.version_id) throw new Error('file_id and version_id are required');
    // Check the calling conversation before creating a Files publish request,
    // so a refused call never leaves an orphan request behind.
    const callerMetadata = (this.state as any)?.metadata ?? {};
    const conversationId = this.context(input).thread_id;
    if (typeof conversationId !== 'string' || !conversationId.trim()) throw new Error('Approval requires the original conversation. No action was executed.');
    const boundThreadId = typeof callerMetadata.threadId === 'string' ? callerMetadata.threadId.trim() : '';
    if (boundThreadId && boundThreadId !== conversationId) throw new Error('Approval transport does not match the original conversation. No action was executed.');
    const callerChannel = typeof callerMetadata.wsChannel === 'string' && callerMetadata.wsChannel ? callerMetadata.wsChannel : 'sulla-desktop';
    const requestedBy = await this.router.requester(conversationId);
    const draft = await this.containerJson<{
      file?: { path?: string; published_version_id?: string | null; publishedVersionId?: string | null };
      content_base64?: string;
    }>(`/v1/agent-files/${ encodeURIComponent(input.file_id) }?versionId=${ encodeURIComponent(input.version_id) }`, input);
    const path = draft.file?.path ?? `file ${ input.file_id }`;
    const publishedVersionIdValue = draft.file?.published_version_id ?? draft.file?.publishedVersionId;
    const publishedVersionId = typeof publishedVersionIdValue === 'string' && publishedVersionIdValue.length > 0
      ? publishedVersionIdValue
      : null;
    let publishedContentBase64: string | undefined;
    if (publishedVersionId) {
      const published = await this.containerJson<{ content_base64?: string }>(
        `/v1/agent-files/${ encodeURIComponent(input.file_id) }?versionId=${ encodeURIComponent(publishedVersionId) }`, input,
      );
      publishedContentBase64 = published.content_base64;
    }
    const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 2000) : null;
    const exactPromptReviewRequested = path === CODING_MANAGER_PROMPT_PATH;
    const requestResponse = await this.containerRequest(`/v1/files/${ encodeURIComponent(input.file_id) }/versions/${ encodeURIComponent(input.version_id) }/publish-request`, input, {
      method: 'POST',
      headers: {
        'content-type':'application/json',
        ...(exactPromptReviewRequested ? { 'x-sulla-publish-review':'locked-v1', 'x-sulla-publish-receipt':'exact-v1' } : {}),
      },
      body: JSON.stringify({ reason }),
    });
    const request = await requestResponse.json() as {
      id?:string; requestId?:string; receipt_capability?:string; reviewed_collection_id?:string;
      reviewed_path?:string; reviewed_published_version_id?:string | null; reviewed_occurrence_id?:string;
    };
    const requestId = request?.id || request?.requestId;
    if (!requestId) throw new Error('Files service did not return a publish request id');
    const publicationReview = exactPromptReviewRequested ? this.exactPublicationReview(requestResponse, request) : undefined;
    if (exactPromptReviewRequested && !publicationReview) {
      throw new Error('Files did not negotiate an exact-v1 receipt for the coding-manager prompt; no approval was created. Update Files and retry.');
    }
    const reviewedPublishedVersionId = publicationReview ? publicationReview.publishedVersionId : publishedVersionId;
    const payload = await this.payloadBuilder.build({
      requestId,
      fileId: input.file_id,
      versionId: input.version_id,
      path,
      draftContentBase64: draft.content_base64,
      publishedVersionId:reviewedPublishedVersionId,
      publishedContentBase64:publicationReview && publicationReview.publishedVersionId !== publishedVersionId ? undefined : publishedContentBase64,
      reason,
      publicationReview,
    });
    const label = payload.itemKind
      ? `Activate ${ payload.itemKind } '${ payload.itemName }' ${ payload.draftVersionLabel }`
      : `Publish '${ payload.itemName }' ${ payload.draftVersionLabel }`;
    const pending = await this.decisions.pendingApprovalForPayload('filesPublishRequestId', requestId);
    if (pending) {
      if (pending.conversationId !== conversationId) throw new Error('This file version already has an approval pending in its original conversation. No approval was moved or executed.');
      // Same decision, same card: DecisionService already saved it and replays it until delivered.
      return { successBoolean: true, responseString: JSON.stringify({ request_id: requestId, decision_id: pending.id, status: 'pending' }) };
    }
    const { record } = await this.decisions.request({
      kind: 'approval',
      title: `${ label }?`,
      toolName: 'files_request_publish',
      conversationId,
      channel: callerChannel,
      payload,
      requestedBy,
      approvalPresentation: {
        // Fixed system text: what approving does. The agent's own reason stays in payload.reason.
        reason: 'Publishing this draft will make it available to agents.',
        command: 'Files draft publication',
        origin: { kind: 'files_publish' },
      },
    }, 7 * 24 * 60 * 60_000);
    // DecisionService saved this approval with its one chat card (in the nearest visible chat) and delivers it.
    return { successBoolean: true, responseString: JSON.stringify({ request_id: requestId, decision_id: record.id, status: 'pending' }) };
  }

  private exactPublicationReview(response:Response, request:Record<string, unknown>):{
    receiptCapability:'exact-v1'; collectionId:string; path:string; publishedVersionId:string | null; activeOccurrenceId:string;
  } | undefined {
    const base = request.reviewed_published_version_id;
    if (response.headers.get('x-sulla-publish-review') !== 'locked-v1'
      || response.headers.get('x-sulla-publish-receipt') !== 'exact-v1'
      || request.receipt_capability !== 'exact-v1'
      || request.reviewed_path !== CODING_MANAGER_PROMPT_PATH
      || typeof request.reviewed_collection_id !== 'string' || !request.reviewed_collection_id.trim()
      || !Object.hasOwn(request, 'reviewed_published_version_id')
      || !(base === null || typeof base === 'string' && base.trim().length > 0)
      || typeof request.reviewed_occurrence_id !== 'string' || !request.reviewed_occurrence_id.trim()) return undefined;
    return {
      receiptCapability:'exact-v1',
      collectionId:request.reviewed_collection_id,
      path:CODING_MANAGER_PROMPT_PATH,
      publishedVersionId:base as string | null,
      activeOccurrenceId:request.reviewed_occurrence_id,
    };
  }
}
