// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The one-decision-funnel contract (Jonathon, 2026-11-29: decisions land in
 * the chat thread ALWAYS and on the Decide page ALWAYS).
 *
 *   (a) Static guard: the TypeScript compiler API enumerates every production
 *       decision creation call, direct human_decisions/decision_chat_cards
 *       insert and tool_question/tool_approval card emitter, and compares them
 *       with the explicit registry below. A new path that bypasses
 *       DecisionService (or a stale registry entry) fails this spec.
 *   (b) Real adapters: each entry point runs through its real producer and a
 *       real DecisionService and must leave exactly one Decide row and one chat
 *       card outbox entry with the same id, in the expected chat thread.
 *   (c) Settlement: answering in chat or Decide settles that one record once;
 *       the duplicate is refused, and an agent can never settle a human-only one.
 */

import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});
const live = vi.hoisted(() => ({ service: undefined as any }));
// Production adapters import the process-wide DecisionService; route them to this spec's real instance.
vi.mock('../../../services/DecisionService', async(importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/DecisionService')>();
  const decisionService = new Proxy({}, { get: (_target, key) => {
    const value = live.service?.[key];
    return typeof value === 'function' ? value.bind(live.service) : value;
  } });
  return { ...actual, decisionService };
});
vi.mock('../../../tools/toolRuntime', () => ({ toolRuntime: {
  publishApprovalCoordinator: { start: () => undefined },
  publishApprovalRouter:      { requester: async() => undefined },
} }));

import { DecisionService } from '../../../services/DecisionService';
import { DecisionChatCardWriter, type DecisionCardOutbox } from '../../../services/DecisionChatCardWriter';
import { BlockerDecisionPublisher } from '../../../services/BlockerDecisionPublisher';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import { OrgContactRequestDecisionPrompter } from '../../../services/OrgContactRequestDecisionPrompter';
import { AskUserQuestionWorker } from '../../../tools/meta/ask_user_question';
import { BaseTool } from '../../../tools/base';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';
import { FilesRequestPublishWorker } from '../../../tools/files/request_publish';
import { ToolApprovalGate } from '../../../tools/ToolApprovalGate';
import { ClerkApprovalCoordinator } from '../../../integrations/clerk/ClerkApprovalCoordinator';
import { PublishApprovalRouter } from '../../../tools/files/PublishApprovalRouter';
import { WorkflowHumanInputRequester } from '../../../workflow/WorkflowHumanInputRequester';
import { WorkflowDecisionResumer } from '../../../workflow/WorkflowDecisionResumer';
import type { DecisionCardBackfillStore } from '../../../services/DecisionCardBackfill';
import { MCPServerHost } from '@pkg/main/MCPServerHost';

import type { DecisionChatCard } from '../../../services/DecisionChatCard';
import type { DecisionRecord } from '@pkg/shared/decisions';

// ─── (a) Static guard ────────────────────────────────────────────────────

const PKG_ROOT = path.resolve(__dirname, '../../../..');
const SCANNED_DIRS = ['agent', 'main', 'shared', 'pages'];

type Signal = 'create:request' | 'create:requestQuestion' | 'create:reconcileBlockerDecision' | 'insert' | 'card:tool_question' | 'card:tool_approval' | 'legacy:park';
interface RegisteredSite { file: string; scope: string; signal: Signal; why: string }

/**
 * Every production site allowed to create a decision, write its row/card, or
 * build a decision card. Anything else fails. Keep the reason honest.
 */
const REGISTRY: RegisteredSite[] = [
  // The funnel itself.
  { file: 'agent/app/Repositories/HumanDecisionRepository.ts', scope: 'HumanDecisionRepository.insert', signal: 'insert', why: 'Only DecisionService calls it; writes row + card outbox in one statement.' },
  { file: 'agent/services/DecisionChatCard.ts', scope: 'DecisionChatCardComposer.compose', signal: 'card:tool_question', why: 'The one card builder used by DecisionService.' },
  { file: 'agent/services/DecisionChatCard.ts', scope: 'DecisionChatCardComposer.compose', signal: 'card:tool_approval', why: 'The one card builder used by DecisionService.' },
  { file: 'agent/repositories/DecisionChatCardOutboxRepository.ts', scope: 'DecisionChatCardOutboxRepository.addMissing', signal: 'insert', why: 'DecisionCardBackfill: the one card of a LIVE decision saved before the outbox existed; ON CONFLICT DO NOTHING.' },
  // Producers: each hands its request to DecisionService and returns a receipt.
  { file: 'agent/tools/meta/ask_user_question.ts', scope: 'AskUserQuestionWorker._validatedCall', signal: 'create:requestQuestion', why: 'ask_user_question (graph, CLI, tab, hidden sub-agent, task:true).' },
  { file: 'main/MCPServerHost.ts', scope: 'MCPServerHost.buildMcpServer', signal: 'create:requestQuestion', why: 'mcp__sulla-native__ask_user_question.' },
  { file: 'agent/tools/base.ts', scope: 'BaseTool.call', signal: 'create:request', why: 'Tool-approval policy and relayed-write gates through the registered DecisionService port.' },
  { file: 'agent/tools/ToolApprovalGate.ts', scope: 'ToolApprovalGate.check', signal: 'create:request', why: 'The same tool-approval policy gate for the Clerk direct-proxy route (no tool instance) through the registered DecisionService port.' },
  { file: 'agent/integrations/clerk/ClerkApprovalCoordinator.ts', scope: 'ClerkApprovalCoordinator.request', signal: 'create:request', why: 'Clerk production-change tap: one exact-request approval through the registered DecisionService port; never dispatches on approval.' },
  { file: 'agent/tools/files/request_publish.ts', scope: 'FilesRequestPublishWorker._validatedCall', signal: 'create:request', why: 'files/request_publish durable approval.' },
  { file: 'agent/services/BlockerDecisionPublisher.ts', scope: 'BlockerDecisionPublisher.publish', signal: 'create:reconcileBlockerDecision', why: 'report_progress blockers.' },
  { file: 'agent/services/BlockerDecisionPublisher.ts', scope: 'RuntimeBlockerDecisionAccess.reconcileBlockerDecision', signal: 'create:reconcileBlockerDecision', why: 'Lazy DecisionService access for blockers.' },
  { file: 'agent/services/OrgContactRequestDecisionPrompter.ts', scope: 'OrgContactRequestDecisionPrompter.ask', signal: 'create:request', why: 'Cross-Desktop first contact (human-only question with a waiter for held-message trust).' },
  { file: 'agent/services/OrgContactRequestDecisionPrompter.ts', scope: 'DesktopContactDecisionStore.request', signal: 'create:request', why: 'Lazy DecisionService access for first contact.' },
  { file: 'agent/workflow/WorkflowHumanInputRequester.ts', scope: 'WorkflowHumanInputRequester.ask', signal: 'create:requestQuestion', why: 'Workflow user-input node, needs-user-input hand-back, blocked workflow sub-agent (open text).' },
  { file: 'agent/workflow/WorkflowHumanInputRequester.ts', scope: 'RuntimeWorkflowHumanInputDecisions.requestQuestion', signal: 'create:requestQuestion', why: 'Lazy DecisionService access for workflows.' },
  // Presentation/transport of an existing decision by id; never a creator.
  { file: 'agent/database/models/MessageDispatcher.ts', scope: 'handleChatMessage', signal: 'card:tool_question', why: 'Decodes a delivered card into the transcript (deduplicated by id).' },
  { file: 'agent/database/models/MessageDispatcher.ts', scope: 'handleChatMessage', signal: 'card:tool_approval', why: 'Decodes a delivered card into the transcript (deduplicated by id).' },
  { file: 'pages/chat/services/PersonaAdapter.ts', scope: 'PersonaAdapter.mapBackendMessage', signal: 'card:tool_question', why: 'Renderer maps a delivered card.' },
  { file: 'pages/chat/services/PersonaAdapter.ts', scope: 'PersonaAdapter.mapBackendMessage', signal: 'card:tool_approval', why: 'Renderer maps a delivered card.' },
  { file: 'pages/chat/services/ApprovalTranscriptProjector.ts', scope: 'ApprovalTranscriptProjector.project', signal: 'card:tool_question', why: 'Renderer projects an existing row it does not already show (same id).' },
  { file: 'pages/chat/services/ApprovalTranscriptProjector.ts', scope: 'ApprovalTranscriptProjector.project', signal: 'card:tool_approval', why: 'Renderer projects an existing row it does not already show (same id).' },
  { file: 'pages/chat/components/sidedock/ForYouPanel.vue', scope: 'questionMessage', signal: 'card:tool_question', why: 'For You renders an existing decision by its id; answers settle once through ChatDecisions -> DecisionService (duplicate refused).' },
  { file: 'main/cloud/relay/DesktopRelayAgentBridge.ts', scope: '<module>', signal: 'card:tool_question', why: 'Mobile/cloud relay transports the same card id; never creates one.' },
  { file: 'main/cloud/relay/DesktopRelayAgentBridge.ts', scope: '<module>', signal: 'card:tool_approval', why: 'Mobile/cloud relay transports the same card id; never creates one.' },
];

/**
 * Allowed legacy exception: ApprovalService raw cards predate the funnel. They are kept
 * only so an old raw card can still settle (approval:resolve / question:resolve fallbacks,
 * mobile relay). No production code may park a new raw approval or question.
 */
const LEGACY_EXCEPTIONS = ['agent/services/ApprovalService.ts'];

/** Workflow controls that are deliberately not human decisions. */
const NON_DECISION_CONTROLS = [
  { file: 'agent/tools/workflow/pause_workflow.ts', why: 'Manual cooperative pause flag; it asks the human nothing.' },
  { file: 'agent/tools/agents/answer_decision.ts', why: 'A transition of an existing decision; never a new row.' },
];

interface FoundSite { file: string; scope: string; signal: Signal }

/** Finds decision creation, insert and card-emission sites with the TypeScript compiler API. */
class DecisionSiteScanner {
  private static readonly CREATORS = new Set(['request', 'requestQuestion', 'reconcileBlockerDecision']);
  private static readonly CARD_KINDS = new Set(['tool_question', 'tool_approval']);
  private static readonly EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

  constructor(private readonly root: string) {}

  scan(dirs: string[]): FoundSite[] {
    return dirs.flatMap(dir => this.files(path.join(this.root, dir))).flatMap(file => this.scanFile(file));
  }

  scanSource(rel: string, text: string): FoundSite[] {
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const found: FoundSite[] = [];
    const visit = (node: ts.Node): void => {
      const signal = this.signalFor(node, source);
      if (signal) found.push({ file: rel, scope: this.scopeOf(node), signal });
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }

  private files(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return ['node_modules', 'tests', '__tests__'].includes(entry.name) ? [] : this.files(full);
      return /\.(ts|vue)$/.test(entry.name) && !/\.(spec|test)\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
    });
  }

  private scanFile(file: string): FoundSite[] {
    let text = fs.readFileSync(file, 'utf8');
    if (file.endsWith('.vue')) text = [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]).join('\n');
    return this.scanSource(path.relative(this.root, file).split(path.sep).join('/'), text);
  }

  private signalFor(node: ts.Node, source: ts.SourceFile): Signal | undefined {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      if (DecisionSiteScanner.CREATORS.has(name) && /decision/i.test(node.expression.expression.getText(source))) return `create:${ name }` as Signal;
      if (name === 'parkPending' || name === 'parkQuestion') return 'legacy:park';
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && /INSERT\s+INTO\s+(human_decisions|decision_chat_cards)\b/i.test(node.text)) return 'insert';
    if (ts.isStringLiteralLike(node) && DecisionSiteScanner.CARD_KINDS.has(node.text) && this.emitsKind(node)) return `card:${ node.text }` as Signal;
    return undefined;
  }

  /** A card kind used as a value (property, argument, variable, array entry) rather than compared or typed. */
  private emitsKind(node: ts.StringLiteralLike): boolean {
    const parent = node.parent;
    if (ts.isLiteralTypeNode(parent) || ts.isCaseClause(parent)) return false;
    if (ts.isBinaryExpression(parent) && DecisionSiteScanner.EQUALITY.has(parent.operatorToken.kind)) return false;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
    if (ts.isElementAccessExpression(parent) || ts.isIndexedAccessTypeNode(parent)) return false;
    // `[...].includes(kind)` style membership tests are reads, not emissions.
    if (ts.isArrayLiteralExpression(parent) && ts.isPropertyAccessExpression(parent.parent) && parent.parent.name.text === 'includes') return false;
    return true;
  }

  private scopeOf(node: ts.Node): string {
    const names: string[] = [];
    for (let current = node.parent; current; current = current.parent) {
      if ((ts.isMethodDeclaration(current) || ts.isFunctionDeclaration(current) || ts.isClassDeclaration(current)) && current.name) names.unshift(current.name.getText());
    }
    return names.join('.') || '<module>';
  }
}

const key = (site: { file: string; scope: string; signal: string }) => `${ site.file } :: ${ site.scope } :: ${ site.signal }`;

describe('decision entry-point contract — (a) static guard', () => {
  const scanner = new DecisionSiteScanner(PKG_ROOT);
  const found = scanner.scan(SCANNED_DIRS);

  it('finds no decision creator, row/card insert or card emitter outside the registry', () => {
    // risk: data accuracy — a new path that bypasses DecisionService would show a decision in only one place.
    const registered = new Set(REGISTRY.map(key));
    const unregistered = [...new Set(found.filter(site => site.signal !== 'legacy:park').map(key))].filter(site => !registered.has(site));
    expect(unregistered, 'Route new decisions through DecisionService.request/requestQuestion; never insert rows or emit cards directly.').toEqual([]);
  });

  it('keeps the registry exact, so a removed or moved site cannot hide a new one', () => {
    const present = new Set(found.map(key));
    expect(REGISTRY.map(key).filter(site => !present.has(site))).toEqual([]);
  });

  it('allows ApprovalService raw cards only as a settle-only legacy exception', () => {
    // risk: permissions — the legacy raw-card path has no Decide row and must not be used to create a decision.
    expect(found.filter(site => site.signal === 'legacy:park' && !LEGACY_EXCEPTIONS.includes(site.file)).map(key)).toEqual([]);
  });

  it('keeps pause_workflow and answer_decision as non-decision controls', () => {
    for (const control of NON_DECISION_CONTROLS) {
      expect(fs.existsSync(path.join(PKG_ROOT, control.file)), control.file).toBe(true);
      expect(found.filter(site => site.file === control.file).map(key), control.why).toEqual([]);
    }
  });

  it('routes every workflow human-input pause through the decision funnel', () => {
    // risk: data accuracy — workflow input prompts must be decisions, not plain chat text the human can miss in Decide.
    const file = 'agent/controllers/PlaybookController.ts';
    const source = ts.createSourceFile(file, fs.readFileSync(path.join(PKG_ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const blocks: { label: string; asks: boolean }[] = [];
    const asksHuman = (node: ts.Node): boolean => (ts.isCallExpression(node) && node.expression.getText(source) === 'this.askHuman') || !!ts.forEachChild(node, child => asksHuman(child) || undefined);
    const visit = (node: ts.Node): void => {
      if (ts.isCaseClause(node) && node.expression.getText(source) === "'await_user_input'") blocks.push({ label: 'await_user_input', asks: asksHuman(node) });
      if (ts.isIfStatement(node) && /^(handBack\.needsUserInput)$/.test(node.expression.getText(source))) blocks.push({ label: 'needs_user_input', asks: asksHuman(node.thenStatement) });
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'reason' && node.initializer.getText(source) === "'agent_blocked'") {
        let block: ts.Node = node;
        while (block.parent && !ts.isBlock(block)) block = block.parent;
        blocks.push({ label: 'agent_blocked', asks: asksHuman(block) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(blocks.map(block => block.label).sort()).toEqual(['agent_blocked', 'await_user_input', 'needs_user_input']);
    expect(blocks.filter(block => !block.asks)).toEqual([]);
  });

  it('flags a bypass the way a careless producer would write it', () => {
    // Guard self-test: a direct card emit, a direct insert and a raw park are all detected.
    const bypass = [
      "class Rogue { async go() { await this.emitMessage('', 'tool_question', {}); }",
      "  async save(db: any) { await db.query('INSERT INTO human_decisions (id) VALUES ($1)', ['x']); }",
      "  async ws(bus: any) { await bus.send('c', { data: { kind: 'tool_approval' } }); }",
      "  park(svc: any) { return svc.parkQuestion('id'); } }",
    ].join('\n');
    expect(scanner.scanSource('agent/rogue.ts', bypass).map(site => site.signal).sort()).toEqual(['card:tool_approval', 'card:tool_question', 'insert', 'legacy:park']);
  });
});

// ─── (b)/(c) Real adapters through a real DecisionService ─────────────────

/** In-memory human_decisions + decision_chat_cards with the repository's one-statement insert. */
class DecisionStore {
  readonly rows = new Map<string, DecisionRecord>();
  readonly cards = new Map<string, DecisionChatCard & { delivered: boolean }>();
  readonly insertCalls: string[] = [];

  readonly repository = {
    insert: vi.fn(async(record: DecisionRecord, _session: string, card: DecisionChatCard) => {
      this.insertCalls.push(record.id);
      if (!card || card.decisionId !== record.id) throw new Error('A decision is saved only with its own chat card.');
      if (this.rows.has(record.id)) throw new Error('duplicate key');
      this.rows.set(record.id, structuredClone(record));
      this.cards.set(record.id, { ...structuredClone(card), delivered: false });
    }),
    settle: vi.fn(async(id: string, status: string, next: DecisionRecord) => this.transition(id, { ...next, status } as DecisionRecord)),
    settleDurablePublish: vi.fn(async(id: string, status: string, next: DecisionRecord) => this.transition(id, { ...next, status } as DecisionRecord)),
    expirePending: vi.fn(async(id: string) => this.transition(id, { ...this.rows.get(id)!, status: 'expired' }) ? this.rows.get(id) : undefined),
    expireUnavailableApprovals: vi.fn(async() => []),
    listRecent: vi.fn(async() => [...this.rows.values()]),
  };

  readonly hops = new Map<string, { visible: boolean; parentThreadId?: string; parentChannel?: string }>();
  readonly pending = {
    ancestry: vi.fn(async(id: string) => [id]),
    cardHop: vi.fn(async(threadId: string) => this.hops.get(threadId) ?? null),
    taskForThread: vi.fn(async() => null),
    findOpenQuestion: vi.fn(async() => undefined),
    findById: vi.fn(async(id: string) => this.rows.get(id)),
    findApproval: vi.fn(async() => undefined),
    preserveAncestry: vi.fn(async() => undefined),
    openPublishApprovalsForFile: vi.fn(async(fileId: string) => [...this.rows.values()]
      .filter(row => ['pending', 'deferred'].includes(row.status) && row.kind === 'approval'
        && !!row.payload?.filesPublishRequestId && row.payload?.fileId === fileId)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))),
    latestBlockerForTask: vi.fn(async() => undefined),
    findConversation: vi.fn(async(id: string) => ({ id })),
    recordQuestionAnswer: vi.fn(async(record: DecisionRecord, answers: DecisionRecord['answers'], delivery?: 'queued' | 'processing') => this.recordAnswer(record, answers, delivery)),
    queueLateAnswer: vi.fn(async(record: DecisionRecord, answers: DecisionRecord['answers']) => this.recordAnswer(record, answers)),
    markQuestionAnswerDelivered: vi.fn(async(id: string) => {
      const row = this.rows.get(id);
      if (!row || !['queued', 'processing'].includes(row.answerDelivery ?? '')) return false;
      this.rows.set(id, { ...row, answerDelivery: 'delivered' });
      return true;
    }),
    markQuestionAnswerUnavailable: vi.fn(async(id: string) => {
      const row = this.rows.get(id);
      if (row && ['queued', 'processing'].includes(row.answerDelivery ?? '')) this.rows.set(id, { ...row, answerDelivery: 'unavailable' });
    }),
  };

  readonly outbox: DecisionCardOutbox = {
    undelivered: async(threadId?: string) => [...this.cards.values()].filter(card => !card.delivered && (!threadId || card.threadId === threadId)),
    markDelivered: async(id: string) => { const card = this.cards.get(id); if (!card || card.delivered) return false; card.delivered = true; return true },
    recordFailedAttempt: async() => undefined,
  };

  /** Mirrors the outbox repository's LIVE predicate and ON CONFLICT DO NOTHING insert. */
  readonly backfillStore: DecisionCardBackfillStore = {
    liveWithoutCard: async(now: number) => [...this.rows.values()].filter(row => !this.cards.has(row.id) && this.isLive(row, now)),
    addMissing:      async(card: DecisionChatCard, now: number) => {
      const row = this.rows.get(card.decisionId);
      if (!row || this.cards.has(card.decisionId) || !this.isLive(row, now)) return false;
      this.cards.set(card.decisionId, { ...structuredClone(card), delivered: false });
      return true;
    },
  };

  private isLive(row: DecisionRecord, now: number): boolean {
    if (['answered', 'approved', 'denied'].includes(row.status) || ['dismissed', 'answered'].includes(row.attention ?? '')) return false;
    return row.kind === 'question'
      ? row.attention === 'active' || ['pending', 'deferred'].includes(row.status)
      : ['pending', 'deferred'].includes(row.status) && row.expiresAt > now;
  }

  readonly sent: { channel: string; message: any }[] = [];
  busUp = true;
  readonly writer = new DecisionChatCardWriter(this.outbox, async() => ({
    send: async(channel: string, message: unknown) => { if (!this.busUp) return false; this.sent.push({ channel, message }); return true },
  }));

  readonly answerBus = { send: vi.fn(async(_channel: string, _message: { type: string; data: Record<string, unknown> }) => true) };
  readonly lateAnswers = new LateDecisionAnswerHandler(this.pending as any, { find: async(id: string) => ({ id }) }, this.answerBus);

  readonly service = new DecisionService(this.lateAnswers, {
    decisions:         this.repository as any,
    pendingDecisions:  this.pending as any,
    parentFyiNotifier: { notify: async() => undefined } as any,
    askerWaiter:       { park: async() => undefined, parkQuestionAsker: async() => false },
    routeResolver:     { resolve: async() => [] } as any,
    cardWriter:        this.writer,
    cardBackfillStore: this.backfillStore,
  });

  private recordAnswer(record: DecisionRecord, answers: DecisionRecord['answers'], delivery: 'queued' | 'processing' = 'queued'): DecisionRecord | undefined {
    const row = this.rows.get(record.id);
    if (!row || row.attention === 'answered') return undefined;
    const next = { ...row, status: 'answered' as const, attention: 'answered' as const, answers, answeredBy: record.answeredBy, answerDelivery: delivery };
    this.rows.set(record.id, next);
    return next;
  }

  private transition(id: string, next: DecisionRecord): boolean {
    const row = this.rows.get(id);
    if (!row || !['pending', 'deferred'].includes(row.status)) return false;
    this.rows.set(id, next);
    return true;
  }

  /** Let fire-and-forget card delivery finish. */
  async flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
  }
}

class GatedTool extends BaseTool {
  name = 'contract_write_tool';
  description = 'test tool';
  schemaDef = {};
  metadata = { category: 'contract', operationTypes: ['update'] } as any;
  protected async _validatedCall() { return { successBoolean: true, responseString: 'ran' } }
}

class PublishHarness extends FilesRequestPublishWorker {
  constructor(store: DecisionStore, metadata: Record<string, unknown>) {
    super({ start: () => undefined } as any, store.service, new PublishApprovalRouter({ taskForThread: async() => null }));
    (this as any).state = { metadata };
    this.metadata.category = 'files';
    this.sendChatMessage = chatTransport(store, String(metadata.threadId), String(metadata.wsChannel));
  }

  protected override async containerJson<T>(apiPath: string): Promise<T> {
    if (apiPath.includes('publish-request')) return { id: 'files-request-1' } as T;
    return { file: { path: 'Use Cases/skills/contract/SKILL.md' }, content_base64: '' } as T;
  }

  run() { return this._validatedCall({ file_id: 'file-1', version_id: 'version-1' }) }
}

const plain = [{ question: 'Pick a color?', options: [{ label: 'Blue' }, { label: 'Green' }] }];

/** A producer's own chat transport, recorded beside the outbox deliveries so a caller-emitted card counts as a second card. */
function chatTransport(store: DecisionStore, threadId: string, channel: string) {
  return vi.fn(async(content: string, kind?: string, extras?: Record<string, unknown>) => {
    store.sent.push({ channel, message: { type: 'assistant_message', data: { content, kind, thread_id: threadId, ...extras } } });
    return true;
  });
}

function askWorker(store: DecisionStore, threadId: string, wsChannel: string): AskUserQuestionWorker {
  const worker = new AskUserQuestionWorker();
  worker.setState({ metadata: { threadId, wsChannel } } as any);
  worker.sendChatMessage = chatTransport(store, threadId, wsChannel);
  return worker;
}

interface EntryPoint {
  name: string;
  hops?: Record<string, { visible: boolean; parentThreadId?: string; parentChannel?: string }>;
  run(store: DecisionStore): Promise<unknown>;
  thread: string;
  channel: string;
  kind: DecisionChatCard['kind'];
}

const hidden = (parent: string, channel = 'sulla-desktop') => ({ visible: false, parentThreadId: parent, parentChannel: channel });

const ENTRY_POINTS: EntryPoint[] = [
  {
    name: 'ask_user_question from a top-level chat', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_question',
    run: store => askWorker(store, 'root-chat', 'sulla-desktop').call({ questions: plain }),
  },
  {
    name: 'ask_user_question from a hidden sub-agent two levels deep', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_question',
    hops: { grandchild: hidden('child', 'child-channel'), child: hidden('root-chat') },
    run: store => askWorker(store, 'grandchild', 'worker-channel').call({ questions: plain }),
  },
  {
    name: 'ask_user_question from an agent tab', thread: 'tab-thread', channel: 'tab-channel', kind: 'tool_question',
    hops: { 'tab-thread': { visible: true, parentThreadId: 'root-chat', parentChannel: 'sulla-desktop' } },
    run: store => askWorker(store, 'tab-thread', 'tab-channel').call({ questions: plain }),
  },
  {
    name: 'ask_user_question with task:true', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_question',
    run: store => askWorker(store, 'root-chat', 'sulla-desktop').call({ questions: [{ question: 'Sign in to the vault', task: true, command: 'sulla login' }] }),
  },
  {
    name: 'mcp__sulla-native__ask_user_question', thread: 'mcp-thread', channel: 'sulla-desktop', kind: 'tool_question',
    run: async() => {
      const session = { state: { metadata: { threadId: 'mcp-thread', wsChannel: 'sulla-desktop' } } };
      return (new MCPServerHost() as any).buildMcpServer(session)._registeredTools.ask_user_question.handler({ questions: plain }, {});
    },
  },
  {
    name: 'report_progress worker blocker', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_question',
    hops: { 'worker-thread': hidden('root-chat') },
    run: store => new BlockerDecisionPublisher(store.service).publish({
      target: { jobId: 'job-1', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', threadId: 'worker-thread', label: 'Worker' },
      checkin: { blockers: ['Need the staging URL'] }, blockersChanged: true,
    } as any, 'worker-thread', 'worker-channel'),
  },
  {
    name: 'tool-approval policy gate', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_approval',
    run: async store => {
      toolDecisionPort.register({ requiresApproval: async() => true, request: (input, timeout, signal) => store.service.request(input, timeout, signal) });
      const tool = new GatedTool();
      tool.setState({ metadata: { threadId: 'root-chat', wsChannel: 'sulla-desktop' } } as any);
      tool.sendChatMessage = chatTransport(store, 'root-chat', 'sulla-desktop');
      const pending = tool.call({});
      await store.flush();
      const [id] = store.rows.keys();
      await store.service.resolve({ id, conversationId: 'root-chat', action: 'approved' }, { kind: 'human' });
      return pending;
    },
  },
  {
    name: 'relayed-write gate', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_approval',
    run: async store => {
      toolDecisionPort.register({ requiresApproval: async() => false, request: (input, timeout, signal) => store.service.request(input, timeout, signal) });
      const tool = new GatedTool();
      tool.setState({ metadata: { threadId: 'root-chat', wsChannel: 'sulla-desktop', relayed: true, sideEffect: 'write' } } as any);
      tool.sendChatMessage = chatTransport(store, 'root-chat', 'sulla-desktop');
      const pending = tool.call({});
      await store.flush();
      const [id] = store.rows.keys();
      await store.service.resolve({ id, conversationId: 'root-chat', action: 'denied' }, { kind: 'human' });
      return pending;
    },
  },
  {
    name: 'Clerk direct-proxy tool-approval gate', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_approval',
    run: async store => {
      const gate = new ToolApprovalGate({ requiresApproval: async() => true, request: (input, timeout, signal) => store.service.request(input, timeout, signal) });
      const pending = gate.check({ name: 'clerk_get_user', category: 'clerk', conversationId: 'root-chat', channel: 'sulla-desktop' });
      await store.flush();
      const [id] = store.rows.keys();
      await store.service.resolve({ id, conversationId: 'root-chat', action: 'approved' }, { kind: 'human' });
      return pending;
    },
  },
  {
    name: 'Clerk production-change tap', thread: 'root-chat', channel: 'sulla-desktop', kind: 'tool_approval',
    run: store => new ClerkApprovalCoordinator({
      request:                (input, timeout, signal) => store.service.request(input, timeout, signal),
      findApprovalForPayload: async() => undefined,
    }, async() => 'grant').request('clerk-op-1', {
      identityHash: 'caller', requestHash: 'request', conversationId: 'root-chat', channel: 'sulla-desktop', title: 'Clerk production change?',
    }),
  },
  {
    name: 'files/request_publish from a hidden sub-agent', thread: 'root-chat', channel: 'root-channel', kind: 'tool_approval',
    hops: { 'publisher-thread': hidden('root-chat', 'root-channel') },
    run: store => new PublishHarness(store, { threadId: 'publisher-thread', wsChannel: 'worker-channel' }).run(),
  },
  {
    name: 'cross-Desktop agent-to-agent first contact', thread: 'org-conversation', channel: 'sulla-desktop', kind: 'tool_question',
    run: async store => {
      const shown = vi.fn(async() => undefined);
      await new OrgContactRequestDecisionPrompter().request({
        orgId: 'org-1', senderUserId: 'sender-1', senderName: 'Dana', orgName: 'Acme', shown, resolve: vi.fn(async() => []),
        messages: [{ data: { orgId: 'org-1', conversationId: 'org-conversation' } }],
      } as any);
      await store.flush();
      expect(shown).toHaveBeenCalledTimes(1);
    },
  },
  {
    name: 'workflow user-input node (open text)', thread: 'workflow-chat', channel: 'sulla-desktop', kind: 'tool_question',
    run: () => new WorkflowHumanInputRequester().ask({ conversationId: 'workflow-chat', channel: 'sulla-desktop', reason: 'user-input', nodeId: 'n1', nodeLabel: 'Collect URL', prompt: 'Which staging URL?' }),
  },
  {
    name: 'workflow node hand-back needing user input (open text)', thread: 'workflow-chat', channel: 'sulla-desktop', kind: 'tool_question',
    run: () => new WorkflowHumanInputRequester().ask({ conversationId: 'workflow-chat', channel: 'sulla-desktop', reason: 'needs-user-input', nodeId: 'n2', nodeLabel: 'Research', prompt: 'Which market first?' }),
  },
];

describe('decision entry-point contract — (b) one row and one card per decision', () => {
  let store: DecisionStore;

  beforeEach(() => {
    store = new DecisionStore();
    live.service = store.service;
  });

  afterEach(() => {
    toolDecisionPort.register(new UnavailableToolDecisionPort());
    live.service = undefined;
  });

  it('lets a request waiter consume an OrgContact answer without sending a second chat message', async() => {
    // risk: duplicate agent input — the waiter already consumes this human answer, so it must not also arrive as a user message.
    const resolveHeld = vi.fn(async() => []);
    const shown = vi.fn(async() => undefined);
    const decisionStore = {
      request: (input: any, timeoutMs: number) => store.service.request(input, timeoutMs),
    };
    const prompter = new OrgContactRequestDecisionPrompter(decisionStore as any);

    await prompter.request({
      orgId: 'org-1', senderUserId: 'sender-1', senderName: 'Dana', orgName: 'Acme', shown, resolve: resolveHeld,
      messages: [{ data: { orgId: 'org-1', conversationId: 'org-conversation' } }],
    } as any);
    await vi.waitFor(() => expect(store.rows.size).toBe(1));
    await vi.waitFor(() => expect(shown).toHaveBeenCalledOnce());

    const [record] = [...store.rows.values()];
    expect(record).toBeDefined();
    if (!record) throw new Error('The OrgContact decision was not saved.');
    await expect(store.service.resolve({ id: record.id, conversationId: record.conversationId, action: 'answered', answers: [
      { question: record.questions![0].question, selected: ['Just this once'] },
    ] }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    await vi.waitFor(() => expect(resolveHeld).toHaveBeenCalledExactlyOnceWith('just_this_once'));

    expect(store.answerBus.send).not.toHaveBeenCalled();
    expect(store.rows.get(record.id)).toMatchObject({ status: 'answered', attention: 'answered' });
  });

  it.each(ENTRY_POINTS.map(entry => [entry.name, entry] as const))('%s', async(_name, entry) => {
    // risk: data accuracy — every decision is both a Decide row and a card in its nearest visible chat thread, with one shared id.
    for (const [thread, hop] of Object.entries(entry.hops ?? {})) store.hops.set(thread, hop);

    await entry.run(store);
    await store.flush();

    expect(store.insertCalls).toHaveLength(1);
    const [row] = [...store.rows.values()];
    const card = store.cards.get(row.id);
    expect(card).toMatchObject({ decisionId: row.id, threadId: entry.thread, channel: entry.channel, kind: entry.kind, delivered: true });
    const idField = entry.kind === 'tool_question' ? 'toolQuestion' : 'toolApproval';
    const deliveries = store.sent.filter(send => send.message?.data?.kind === entry.kind);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ channel: entry.channel, message: { type: 'assistant_message', data: { thread_id: entry.thread } } });
    expect(deliveries[0].message.data[idField][entry.kind === 'tool_question' ? 'questionId' : 'approvalId']).toBe(row.id);
  });

  it('keeps an undelivered card in the outbox and replays it exactly once when its conversation opens', async() => {
    // risk: data accuracy — a dropped websocket send must not leave a Decide row without its chat card.
    store.busUp = false;
    await askWorker(store, 'root-chat', 'sulla-desktop').call({ questions: plain });
    await store.flush();
    const [id] = store.rows.keys();
    expect(store.cards.get(id)?.delivered).toBe(false);

    store.busUp = true;
    store.pending.preserveAncestry = vi.fn(async() => undefined) as any;
    (store.pending as any).listForConversation = vi.fn(async() => []);
    (store.pending as any).expireOpenDecisions = vi.fn(async() => []);
    await store.service.listForConversation('root-chat');
    await store.service.replayCards();

    expect(store.cards.get(id)?.delivered).toBe(true);
    expect(store.sent.filter(send => send.message.data.toolQuestion?.questionId === id)).toHaveLength(1);
  });

  it('gives a live decision saved before the card outbox exactly one card; settled history gets none', async() => {
    // risk: data accuracy — on an upgraded install a live Decide row whose old card send failed must still reach chat, once.
    const base = { channel: 'sulla-desktop', title: 'Legacy', createdAt: 1, questions: plain } as const;
    const legacy: DecisionRecord[] = [
      { ...base, id: 'legacy-live', kind: 'question', conversationId: 'root-chat', status: 'pending', attention: 'active', expiresAt: 2 },
      { ...base, id: 'legacy-answered', kind: 'question', conversationId: 'root-chat', status: 'answered', attention: 'answered', expiresAt: 2 },
      { ...base, id: 'legacy-dismissed', kind: 'question', conversationId: 'root-chat', status: 'pending', attention: 'dismissed', expiresAt: 2 },
      { ...base, id: 'legacy-approval-expired', kind: 'approval', conversationId: 'root-chat', status: 'pending', attention: 'active', expiresAt: 2 },
    ] as DecisionRecord[];
    for (const record of legacy) store.rows.set(record.id, record);
    (store.pending as any).expireOpenDecisions = vi.fn(async() => []);

    await store.service.reconcileExpired();
    await store.service.reconcileExpired();
    await store.flush();

    expect([...store.cards.keys()]).toEqual(['legacy-live']);
    expect(store.cards.get('legacy-live')).toMatchObject({ threadId: 'root-chat', kind: 'tool_question', delivered: true });
    expect(store.sent.filter(send => send.message.data.toolQuestion?.questionId === 'legacy-live')).toHaveLength(1);
    expect(store.sent.filter(send => send.message.data.toolQuestion?.questionId !== 'legacy-live')).toHaveLength(0);
  });

  it('shows a reused open question that was saved without a chat card', async() => {
    // risk: data accuracy — reusing a live question must not hand the asker a receipt for a card the human never sees.
    const legacy = { id: 'legacy-open', kind: 'question', conversationId: 'root-chat', channel: 'sulla-desktop', title: 'Legacy', createdAt: 1, expiresAt: 2,
      status: 'pending', attention: 'active', questions: plain } as DecisionRecord;
    store.rows.set(legacy.id, legacy);
    store.pending.findOpenQuestion = vi.fn(async() => legacy) as any;

    const { record, reused } = await store.service.requestQuestion({ conversationId: 'root-chat', channel: 'sulla-desktop', title: 'Legacy', questions: plain });
    await store.flush();

    expect({ id: record.id, reused }).toEqual({ id: 'legacy-open', reused: true });
    expect(store.insertCalls).toEqual([]);
    expect(store.sent.filter(send => send.message.data.toolQuestion?.questionId === 'legacy-open')).toHaveLength(1);
  });

  it('carries an open-text workflow answer back to the workflow by its decision id', async() => {
    // risk: data accuracy — the workflow resumes from its own decision's saved answer, not from unrelated chat text.
    const requester = new WorkflowHumanInputRequester();
    const id = await requester.ask({ conversationId: 'workflow-chat', channel: 'sulla-desktop', reason: 'user-input', nodeId: 'n1', nodeLabel: 'Collect URL', prompt: 'Which staging URL?' });
    expect(store.rows.get(id)?.questions).toEqual([expect.objectContaining({ freeText: true, options: [] })]);
    await expect(requester.answer(id)).resolves.toBeUndefined();

    await store.service.resolve({ id, conversationId: 'workflow-chat', action: 'answered', answers: [{ question: 'Which staging URL?', selected: ['https://staging.example.test'] }] }, { kind: 'human' });

    await expect(requester.answer(id)).resolves.toBe('https://staging.example.test');
  });
});

describe('decision entry-point contract — (c) answering a workflow decision resumes its workflow once', () => {
  it('resumes the paused workflow once whether the human answers in chat or on Decide', async() => {
    // risk: data accuracy — chat and Decide settle the same record; the workflow must resume once, with no second resume on a duplicate.
    const store = new DecisionStore();
    live.service = store.service;
    let waitingOn: string | undefined;
    let resumes = 0;
    const thread = {
      waitsOn: (executionId: string, decisionId: string) => executionId === 'exec-1' && decisionId === waitingOn,
      resume:  (executionId: string, decisionId: string) => { if (executionId !== 'exec-1' || decisionId !== waitingOn) return false; resumes++; waitingOn = undefined; return true },
    };
    const resumer = new WorkflowDecisionResumer({ find: id => id === 'workflow-chat' ? thread : undefined }, store.service);
    const handled: Promise<boolean>[] = [];
    store.service.subscribe(record => { if (resumer.accepts(record)) handled.push(resumer.handle(record)) });

    const id = await new WorkflowHumanInputRequester().ask({
      conversationId: 'workflow-chat', channel: 'sulla-desktop', reason: 'needs-user-input', nodeId: 'n1', nodeLabel: 'Research', prompt: 'Which region?', executionId: 'exec-1',
    });
    waitingOn = id;
    const question = store.rows.get(id)!.questions![0].question;
    const answer = { id, conversationId: 'workflow-chat', action: 'answered' as const, answers: [{ question, selected: ['EU'] }] };

    const fromChat = await store.service.resolve(answer, { kind: 'human' });
    const fromDecide = await store.service.resolve(answer, { kind: 'human' });
    await Promise.all(handled);

    expect(fromChat.settled).toBe(true);
    expect(fromDecide.settled).toBe(false);
    expect(resumes).toBe(1);
    expect(store.answerBus.send).toHaveBeenCalledExactlyOnceWith('sulla-desktop', {
      type: 'decision_answer_queued', data: { decisionId: id },
    });
    expect(store.pending.recordQuestionAnswer).not.toHaveBeenCalled();
    live.service = undefined;
  });
});

describe('decision entry-point contract — (c) answering in either place settles once', () => {
  let store: DecisionStore;

  beforeEach(() => {
    store = new DecisionStore();
    live.service = store.service;
  });

  afterEach(() => { live.service = undefined });

  it('refuses the duplicate when chat and Decide answer the same question', async() => {
    // risk: data accuracy — the chat card (question:resolve) and Decide (decisions:resolve) share one record; a second answer is impossible.
    await askWorker(store, 'root-chat', 'sulla-desktop').call({ questions: plain });
    const [id] = store.rows.keys();
    const chatAnswer = await store.service.resolve({ id, conversationId: 'root-chat', action: 'answered', answers: [{ question: plain[0].question, selected: ['Blue'] }] }, { kind: 'human' });
    const decideAnswer = await store.service.resolve({ id, conversationId: 'root-chat', action: 'answered', answers: [{ question: plain[0].question, selected: ['Green'] }] }, { kind: 'human' });

    expect(chatAnswer.settled).toBe(true);
    expect(decideAnswer.settled).toBe(false);
    expect(store.rows.get(id)?.answers).toEqual([{ question: plain[0].question, selected: ['Blue'] }]);
    expect(store.rows.get(id)?.answerDelivery).toBe('delivered');
    expect(store.pending.recordQuestionAnswer).toHaveBeenCalledWith(expect.objectContaining({ id }), [{ question: plain[0].question, selected: ['Blue'] }], 'processing');
    expect(store.pending.queueLateAnswer).not.toHaveBeenCalled();
    expect(store.answerBus.send).toHaveBeenCalledExactlyOnceWith('sulla-desktop', expect.objectContaining({
      type: 'user_message', data: expect.objectContaining({
        role: 'user', threadId: 'root-chat', content: expect.stringContaining('decision '),
        humanSend: expect.objectContaining({ sendId: expect.stringMatching(/^hs_/), route: 'steer' }),
      }), timestamp: expect.any(Number),
    }));
  });

  it('answers first from Decide into a delegated asker’s exact original chat, then refuses a chat duplicate', async() => {
    // risk: duplicate agent input — delegated human answers must bypass both answer queues and the Files job/task mailbox.
    const delegated: DecisionRecord = {
      id: 'delegated-question', conversationId: 'original-worker-thread', channel: 'worker-channel', title: 'Where to deploy?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      requestedBy: { agentId: 'worker', label: 'Worker', jobId: 'job-7', taskIndex: 4 },
      payload: { answerRoute: 'inbox', askerJobId: 'job-7', askerTaskIndex: '4' },
      questions: [{ question: 'Where to deploy?', options: [{ label: 'Staging', description: 'Test first' }, { label: 'Production' }] }],
    };
    store.rows.set(delegated.id, structuredClone(delegated));
    const answers = [{ question: delegated.questions![0].question, selected: ['Staging'] }];

    const fromDecide = await store.service.resolve({ id: delegated.id, conversationId: delegated.conversationId, action: 'answered', answers }, { kind: 'human' });
    const fromChat = await store.service.resolve({ id: delegated.id, conversationId: delegated.conversationId, action: 'answered', answers: [{ ...answers[0], selected: ['Production'] }] }, { kind: 'human' });

    expect(fromDecide.settled).toBe(true);
    expect(fromChat.settled).toBe(false);
    expect(store.rows.get(delegated.id)).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'delivered', answers });
    expect(store.answerBus.send).toHaveBeenCalledExactlyOnceWith('worker-channel', {
      type: 'user_message', data: {
        role: 'user',
        threadId: 'original-worker-thread', metadata: { source: 'decision_follow_up', inputSource: 'system' },
        humanSend: expect.objectContaining({ sendId: expect.stringMatching(/^hs_/), route: 'steer' }),
        content: expect.stringContaining('Where to deploy?\nOptions:\n1. Staging — Test first\n2. Production\nAnswer: Staging'),
      },
      timestamp: expect.any(Number),
    });
    const deliveredContent = store.answerBus.send.mock.calls[0][1].data.content;
    expect(deliveredContent).toContain('[Human decision] your human answered (decision delegated-question) at ');
    expect(store.pending.recordQuestionAnswer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: delegated.id }), answers, 'processing');
    expect(store.pending.queueLateAnswer).not.toHaveBeenCalled();
    expect(store.pending.taskForThread).not.toHaveBeenCalled();
  });

  it('keeps the settled answer out of queues when the direct chat connection is unavailable', async() => {
    // risk: duplicate agent input — a failed direct send must not fall back to a second mailbox delivery.
    const record: DecisionRecord = {
      id: 'direct-send-failure', conversationId: 'original-chat', channel: 'original-channel', title: 'Pick a color',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      payload: { answerRoute: 'inbox' }, questions: [{ question: 'Pick a color', options: [{ label: 'Blue' }] }],
    };
    store.rows.set(record.id, structuredClone(record));
    store.answerBus.send.mockResolvedValue(false);

    const result = await store.service.resolve({ id: record.id, conversationId: record.conversationId, action: 'answered',
      answers: [{ question: 'Pick a color', selected: ['Blue'] }] }, { kind: 'human' });

    expect(result).toMatchObject({ settled: true, reason: expect.stringContaining('original chat could not be reached') });
    expect(store.rows.get(record.id)).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'unavailable' });
    expect(store.answerBus.send).toHaveBeenCalledOnce();
    expect(store.pending.queueLateAnswer).not.toHaveBeenCalled();
    expect(store.pending.taskForThread).not.toHaveBeenCalled();
  });

  it('refuses the duplicate when an approval is answered twice', async() => {
    // risk: irreversible side effects — one approval authorizes one action, whichever surface answered first.
    const { record, result } = await store.service.request({ kind: 'approval', title: 'Allow write?', toolName: 'write', conversationId: 'root-chat', channel: 'sulla-desktop' });
    const first = await store.service.resolve({ id: record.id, conversationId: 'root-chat', action: 'approved' }, { kind: 'human' });
    const second = await store.service.resolve({ id: record.id, conversationId: 'root-chat', action: 'denied' }, { kind: 'human' });

    expect(first.settled).toBe(true);
    expect(second.settled).toBe(false);
    await expect(result).resolves.toMatchObject({ status: 'approved' });
  });

  it('never lets an agent settle a human-only approval or task', async() => {
    // risk: permissions — approvals and tasks only Jonathon may decide must stay human-only on every path.
    const { record } = await store.service.request({ kind: 'approval', title: 'Allow write?', toolName: 'write', conversationId: 'root-chat', channel: 'sulla-desktop' });
    await askWorker(store, 'root-chat', 'sulla-desktop').call({ questions: [{ question: 'Sign in to the vault', task: true }] });
    const task = [...store.rows.values()].find(row => row.kind === 'question')!;
    const agent = { kind: 'agent' as const, agentId: 'worker', threadId: 'root-chat' };

    await expect(store.service.resolveAs(agent, { id: record.id, conversationId: 'root-chat', action: 'approved' })).resolves.toMatchObject({ settled: false });
    await expect(store.service.resolveAs(agent, { id: task.id, conversationId: 'root-chat', action: 'answered', answers: [{ question: 'Sign in to the vault', selected: ['Done'] }] })).resolves.toMatchObject({ settled: false });
    expect(store.rows.get(record.id)?.status).toBe('pending');
    expect(store.rows.get(task.id)?.attention).toBe('active');
    await store.service.resolve({ id: record.id, conversationId: 'root-chat', action: 'denied' }, { kind: 'human' });
  });
});
