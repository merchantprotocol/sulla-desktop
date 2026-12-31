// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

type Frame = Record<string, unknown>;
type StreamBuffer = { snapshot: string; safeSnapshot: string };

/** Keeps MacLink chat egress to text and explicitly allowlisted, non-actionable cards. */
export class MacLinkChatEgressGuard {
  private readonly streamBuffers = new Map<string, StreamBuffer>();

  /** Hold back a rolling tail so credentials split across snapshots are never emitted piecemeal. */
  streamSnapshot(streamId: string, snapshot: string): string | undefined {
    if (!streamId || typeof snapshot !== 'string') return undefined;
    let buffer = this.streamBuffers.get(streamId);
    if (!buffer || !snapshot.startsWith(buffer.snapshot)) {
      buffer = { snapshot: '', safeSnapshot: '' };
      this.streamBuffers.set(streamId, buffer);
    }
    buffer.snapshot = snapshot;
    // Keep the entire trailing non-whitespace run. Credential-like values can
    // be arbitrarily longer than a fixed holdback, so only a delimiter proves
    // the current token is complete enough to sanitize and release.
    const cutoff = this.safeStreamCutoff(snapshot);
    const safeSnapshot = this.sanitizeText(snapshot.slice(0, cutoff));
    if (safeSnapshot === buffer.safeSnapshot) return undefined;
    buffer.safeSnapshot = safeSnapshot;
    return safeSnapshot;
  }

  private safeStreamCutoff(snapshot: string): number {
    const lastBoundary = Math.max(snapshot.lastIndexOf(' '), snapshot.lastIndexOf('\n'), snapshot.lastIndexOf('\r'), snapshot.lastIndexOf('\t'));
    let cutoff = lastBoundary + 1;
    const lastBegin = snapshot.lastIndexOf('-----BEGIN');
    const lastEnd = snapshot.lastIndexOf('-----END');
    if (lastBegin > lastEnd) cutoff = Math.min(cutoff, lastBegin);
    return Math.max(0, cutoff);
  }

  /** Flush the held tail before a terminal frame and clear per-run content from memory. */
  flushStream(streamId: string): string | undefined {
    const buffer = this.streamBuffers.get(streamId);
    if (!buffer) return undefined;
    this.streamBuffers.delete(streamId);
    const safeSnapshot = this.sanitizeText(buffer.snapshot);
    return safeSnapshot === buffer.safeSnapshot ? undefined : safeSnapshot;
  }

  clearStream(streamId: string): void { this.streamBuffers.delete(streamId) }

  sanitizeText(value: string): string {
    return value
      .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gi, '[redacted private key]')
      .replace(/(\bauthorization["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token|Digest)\s+)?[^"'\s,;}\]]+/gi, '$1[redacted]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[redacted token]')
      .replace(/\beyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*){0,2}(?=$|[\s,;}\]])/g, '[redacted token]')
      .replace(/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprse]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{8,})/g, '[redacted credential]')
      .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret|credential|cookie)["']?\s*[:=]\s*["']?)[^"'\s,;}\]]+/gi, '$1[redacted]')
      .replace(/((?:^|\n)(?:export\s+)?[A-Z_][A-Z0-9_]*=)[^\r\n]+(?=\r?\n(?:export\s+)?[A-Z_][A-Z0-9_]*=|$)/gm, '$1[redacted environment value]');
  }

  chatCommand(value: unknown, targetDeviceId: string): Frame | undefined {
    if (!this.isRecord(value) || value.type !== 'chat' || typeof value.conversationId !== 'string'
        || !/^remote_[A-Za-z0-9_-]{12,180}$/.test(value.conversationId)
        || !this.safeId(value.userMessageId) || typeof value.text !== 'string'
        || !value.text.trim() || value.text.length > 128000
        || typeof value.providerId !== 'string' || !value.providerId.trim() || value.providerId.length > 200
        || typeof value.modelId !== 'string' || !value.modelId.trim() || value.modelId.length > 200
        || (value.agentId !== undefined && !this.safeId(value.agentId))) return undefined;
    return {
      type: 'chat', conversationId: value.conversationId, targetDeviceId,
      userMessageId: value.userMessageId, providerId: value.providerId, modelId: value.modelId,
      ...(typeof value.agentId === 'string' ? { agentId: value.agentId } : {}),
      text: this.sanitizeText(value.text),
    };
  }

  frame(value: unknown): Frame | undefined {
    if (!this.isRecord(value) || typeof value.type !== 'string') return undefined;
    const conversationId = typeof value.conversationId === 'string' ? value.conversationId : undefined;
    const clientRunId = typeof value.clientRunId === 'string' ? value.clientRunId : undefined;
    const userMessageId = typeof value.userMessageId === 'string' ? value.userMessageId : undefined;
    const subscriptionId = typeof value.subscriptionId === 'string' ? value.subscriptionId : undefined;
    const id = typeof value.id === 'string' ? value.id : undefined;
    switch (value.type) {
    case 'ack':
    case 'relay_receipt':
    case 'relay_subscribed':
    case 'relay_cancel_requested':
    case 'stopped':
      return { type: value.type, ...(conversationId ? { conversationId } : {}), ...(clientRunId ? { clientRunId } : {}),
        ...(userMessageId ? { userMessageId } : {}), ...(id ? { id } : {}),
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(value.duplicate === true ? { duplicate: true } : {}), ...(value.accepted === true ? { accepted: true } : {}),
        ...(value.outcome === 'stopped' ? { outcome: 'stopped' } : {}) };
    case 'error':
      return { type: 'error', ...(conversationId ? { conversationId } : {}), ...(clientRunId ? { clientRunId } : {}),
        ...(userMessageId ? { userMessageId } : {}), reason: this.sanitizeText(typeof value.reason === 'string' ? value.reason : 'remote_error'),
        ...(subscriptionId ? { subscriptionId } : {}),
        ...(value.definitelyNotAccepted === true ? { definitelyNotAccepted: true } : {}) };
    case 'chunk':
      return typeof value.delta === 'string' && conversationId && clientRunId
        ? { type: 'chunk', conversationId, clientRunId, delta: this.sanitizeText(value.delta) } : undefined;
    case 'activity':
      return typeof value.message === 'string' && conversationId && clientRunId
        ? { type: 'activity', conversationId, clientRunId, message: this.sanitizeText(value.message) } : undefined;
    case 'done':
    case 'message':
      return typeof value.content === 'string' && conversationId && id
        ? { type: value.type, conversationId, ...(clientRunId ? { clientRunId } : {}), id,
          content: this.sanitizeText(value.content),
          ...(value.contentTruncated === true && Number.isSafeInteger(value.contentLength) && Number(value.contentLength) > value.content.length
            ? { contentTruncated: true, contentLength: Number(value.contentLength) } : {}),
          ...(value.outcome === 'completed' || value.outcome === 'failed' || value.outcome === 'stopped' ? { outcome: value.outcome } : {}) } : undefined;
    case 'card': {
      const card = this.allowlistedToolCard(value.content);
      return card && conversationId && id ? { type: 'card', conversationId, id, content: card } : undefined;
    }
    case 'relay_history_changed':
      return conversationId ? { type: 'relay_history_changed', conversationId } : undefined;
    case 'relay_inventory_device': {
      if (typeof value.requestId !== 'string' || !this.isRecord(value.device) || !this.safeId(value.device.id)) return undefined;
      const device = value.device;
      const models = Array.isArray(device.models) ? device.models.slice(0, 256).flatMap(model => {
        if (!this.isRecord(model) || typeof model.providerId !== 'string' || typeof model.modelId !== 'string') return [];
        return [{ providerId: this.sanitizeText(model.providerId).slice(0, 200), modelId: this.sanitizeText(model.modelId).slice(0, 200) }];
      }) : [];
      const threads = Array.isArray(device.threads) ? device.threads.slice(0, 32).flatMap(thread => {
        if (!this.isRecord(thread) || !this.safeId(thread.id) || !Number.isFinite(thread.updatedAt)) return [];
        return [{ id: thread.id, updatedAt: Number(thread.updatedAt) }];
      }) : [];
      return { type: 'relay_inventory_device', requestId: this.sanitizeText(value.requestId), device: {
        id: device.id, name: this.sanitizeText(typeof device.name === 'string' ? device.name : 'Device').slice(0, 100),
        models, threads, source: 'mac-link',
      } };
    }
    case 'relay_inventory_complete':
      return typeof value.requestId === 'string' ? { type: 'relay_inventory_complete', requestId: this.sanitizeText(value.requestId),
        offline: Array.isArray(value.offline) ? value.offline.filter((id): id is string => this.safeId(id)).slice(0, 24) : [] } : undefined;
    default:
      return undefined;
    }
  }

  historyPage(value: unknown): { messages: Frame[]; removedMessageIds?: string[]; nextCursor: string; hasMore: boolean } | undefined {
    if (!this.isRecord(value) || !Array.isArray(value.messages) || typeof value.nextCursor !== 'string'
        || value.nextCursor.length > 2048 || typeof value.hasMore !== 'boolean') return undefined;
    const messages = value.messages.slice(0, 100).flatMap(raw => {
      if (!this.isRecord(raw) || !this.safeId(raw.id) || typeof raw.content !== 'string'
          || (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'tool')) return [];
      const content = raw.role === 'tool' ? this.allowlistedToolCard(raw.content) : this.sanitizeText(raw.content);
      if (!content) return [];
      return [{ id: raw.id, role: raw.role, content,
        ...(typeof raw.status === 'string' ? { status: raw.status.slice(0, 64) } : {}),
        ...(typeof raw.created_at === 'string' ? { created_at: raw.created_at } : {}),
        ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {}),
        ...(raw.contentTruncated === true && Number.isSafeInteger(raw.contentLength) && Number(raw.contentLength) > content.length
          ? { contentTruncated: true, contentLength: Number(raw.contentLength) } : {}) }];
    });
    const removedMessageIds = Array.isArray(value.removedMessageIds)
      ? [...new Set(value.removedMessageIds.filter((id): id is string => this.safeId(id)))].slice(0, 96)
      : undefined;
    return { messages, ...(removedMessageIds ? { removedMessageIds } : {}), nextCursor: value.nextCursor, hasMore: value.hasMore };
  }

  allowlistedToolCard(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    try {
      const card = JSON.parse(value)?.sullaCard;
      if (card?.version !== 1) return undefined;
      if (card.kind === 'run_outcome' && this.safeId(card.runId)
          && ['completed', 'failed', 'stopped'].includes(card.outcome)) {
        return JSON.stringify({ sullaCard: { version: 1, kind: 'run_outcome', runId: card.runId, outcome: card.outcome } });
      }
      if (card.kind === 'remote_tool_card'
          && ['tool_question', 'tool_approval', 'citation', 'file_patch', 'proactive', 'workflow_document', 'sub_agent_activity', 'html', 'tool'].includes(card.cardKind)
          && typeof card.title === 'string' && card.title.length <= 256
          && typeof card.summary === 'string' && card.summary.length <= 4000
          && (card.status === undefined || ['running', 'success', 'failed'].includes(card.status))) {
        return JSON.stringify({ sullaCard: { version: 1, kind: 'remote_tool_card', cardKind: card.cardKind,
          title: this.sanitizeText(card.title), summary: this.sanitizeText(card.summary), ...(card.status ? { status: card.status } : {}) } });
      }
      return undefined;
    } catch { return undefined }
  }

  private safeId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
  }

  private isRecord(value: unknown): value is Frame {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }
}
