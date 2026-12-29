// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// AgentPersonaRegistry.ts
import { computed, reactive } from 'vue';

import type { PersonaEmotion, PersonaStatus, PersonaTemplateId } from '@pkg/agent';
import { AgentPersonaService } from '@pkg/agent';
import type { A2aInboundEnvelope, RemoteA2aStopMetadata } from '@pkg/shared/conversationServerA2a';

/** The only remote A2A metadata the chat transcript is allowed to consume. */
export interface RemoteA2aMessageMetadata {
  remoteA2a?: A2aInboundEnvelope;
  remoteA2aStop?: RemoteA2aStopMetadata;
}

export interface ChatMessageMetadata extends RemoteA2aMessageMetadata {
  inputProducerId?: string;
  sendId?: string;
}

export interface ChatMessage {
  id:        string;
  createdAt?: number;
  channelId: string;
  threadId?: string;
  role:      'user' | 'assistant' | 'error' | 'system';
  content:   string;
  metadata?: ChatMessageMetadata;
  readinessCleared?: boolean;
  /** Stable key for a transient memory-admission notice. */
  memoryWaitNoticeId?: string;
  terminalRunError?: boolean;
  decisionFollowUpId?: string;
  chatToolActivity?: import('../../tools/ChatToolReporting').ChatToolActivity;
  agentReporting?: 'brief' | 'standard';
  reportingActivity?: 'status' | 'tool';
  /** Wire event IDs folded into this thought record, including its first chunk. */
  thinkingEventIds?: string[];
  replyStreamId?: string;
  /** Text segment of the reply stream; a closed bubble reopens only for its own segment. */
  replySegment?: number;
  /** Whether this closed text segment is a turn-ending answer or interim narration. */
  replyDisposition?: 'interim' | 'final';
  replyAttribution?: { agent?: string; model?: string };
  modelStatus?:      import('../../../shared/agentState/AgentModelStatus').AgentModelStatusValue;
  voiceIdentity?: { voiceId: string; voiceLabel: string; isOwner: boolean; score: number };
  fileReferences?: Array<Record<string, unknown>>;
  inlineFileReference?: { file_id: string; collection_id: string; tool_call_id: string; thread_id: string; };
  kind?:     'text' | 'tool' | 'tool_approval' | 'tool_question' | 'planner' | 'critic' | 'progress' | 'error' | 'thinking' | 'channel_message' | 'a2a_delivery_status' | 'workflow_node' | 'workflow_document' | 'html' | 'sub_agent_activity' | 'sub_agent_exchange' | 'voice_interim' | 'streaming' | 'speak' | 'citation' | 'file_patch' | 'proactive' | 'notice' | 'inline_file_reference' | 'status_report';
  /** When true on a `status_report` message, explicitly clears the live thread status report. */
  clearStatusReport?: boolean;
  a2aDeliveryStatus?: { messageId: string; status: 'sent' | 'delivered' | 'failed'; reason?: string };
  image?: {
    dataUrl:      string;
    alt?:         string;
    contentType?: string;
    path?:        string;
  };
  toolCard?: {
    toolRunId:     string;
    toolName:      string; providerTool?: boolean; toolPayloadRef?: { threadId: string; toolRunId: string };
    description?:  string;
    status:        'running' | 'success' | 'failed';
    args?:         Record<string, unknown>;
    result?:       unknown;
    error?:        string | null;
    label?:        string; // label/summary: display fields from toolCardFormatters
    summary?:      string;
    input?:        string;
    inputIsFull?:  boolean; // input is the complete serialized args, not a formatter summary
    output?:       string;
    outputFormat?: 'text' | 'code' | 'url' | 'json';
  };
  channelMeta?: {
    senderId:      string;
    senderChannel: string;
    fromThreadId?: string;
    toThreadId?:   string;
    senderLabel?:  string;
    senderJobId?:  string;
  };
  workflowNode?: {
    workflowRunId: string;
    nodeId:        string;
    nodeLabel:     string;
    status:        'running' | 'completed' | 'failed' | 'waiting';
    prompt?:       string;
    output?:       string;
    error?:        string;
    nodeIndex:     number;
    totalNodes:    number;
  };
  subAgentActivity?: {
    nodeId:          string;
    nodeLabel:       string;
    status:          'running' | 'completed' | 'failed' | 'blocked';
    thinkingLines:   string[];
    latestThinking?: string;
    output?:         string;
    error?:          string;
  };
  subAgentExchange?: {
    direction:       'to_agent' | 'from_agent';
    agentId:         string;
    label:           string;
    summary:         string;
    detail:          string;
    status:          'running' | 'done' | 'failed' | 'stopped';
    jobId?:          string;
    taskIndex?:      number;
    conversationId?: string;
    native?:         boolean;
  };
  /**
   * Proactive card — Sulla reaching out unprompted (workflow finished,
   * sub-agent completed, heartbeat insight, etc.). Rendered as a
   * cyan-bordered ProactiveCard in the chat. Emitters:
   *   • PlaybookController.releaseWorkflow (workflow done)
   *   • spawn_agent async completion (.then handler)
   *   • HeartbeatNode (optional — when it wants a UI card instead of a
   *     channel_message)
   */
  proactive?: {
    headline: string;
    body:     string;
    /** Structured finished-agent result, when the notice comes from delegated work. */
    result?:  import('../../../shared/agentResults/AgentResultCard').AgentResultCardData;
  };
  /** Source list surfaced as a CitationRow below the reply. Populated by the
   *  CitationExtractor when the model emits a `<citations>` block. */
  citations?: {
    num:     number;
    title:   string;
    origin:  string;
    url?:    string;
  }[];
  /** User-approval request surfaced as a ToolApproval card in the chat
   *  transcript. Populated when a backend tool (or any backend piece)
   *  calls `ApprovalService.parkPending()` and needs the user to make a
   *  decision before the tool's promise can settle. The `approvalId`
   *  round-trips back via the `approval:resolve` IPC when the user
   *  clicks approve/deny. */
  toolApproval?: {
    approvalId: string;
    reason:     string;
    command:    string; title?: string; expiresAt?: number;
    origin?:    { kind: string; [field: string]: unknown };
  };
  /** Multiple-choice question surfaced as an interactive ToolQuestion card.
   *  Populated when a backend tool (in-process `ask_user_question`) or the
   *  MCP `ask_user_question` tool calls `ApprovalService.parkQuestion()` and
   *  needs the user to pick before the promise settles. The `questionId`
   *  round-trips back via the `question:resolve` IPC when the user answers. */
  toolQuestion?: {
    questionId: string;
    questions:  Array<{
      question:     string;
      header?:      string;
      multiSelect?: boolean;
      task?:        boolean;
      command?:     string;
      /** Open-text question: answered in the human's own words, may have no options. */
      freeText?:    boolean;
      options:      Array<{ label: string; description?: string }>;
    }>;
  };
  /**
   * Full routine document published by the `workflow/display` tool to
   * render the workflow in the chat artifact sidebar. The shape mirrors
   * routine.yaml exactly — same field names, same nesting — so the
   * frontend renderer consumes it with zero mapping.
   */
  workflowDocument?: {
    slug:         string;
    id?:          string;
    name?:        string;
    description?: string;
    _status?:     'draft' | 'production' | 'archive';
    viewport?:    { x: number; y: number; zoom: number };
    nodes:        Array<{
      id:       string;
      type:     string;
      position: { x: number; y: number };
      data:     {
        subtype:  string;
        category: string;
        label:    string;
        config?:  Record<string, unknown>;
      };
    }>;
    edges: Array<{
      id:            string;
      source:        string;
      target:        string;
      sourceHandle?: string | null;
      targetHandle?: string | null;
      label?:        string;
      animated?:     boolean;
    }>;
  };
  /**
   * Inline unified-diff surfaced as a PatchBlock in the transcript. Emitted
   * by ClaudeCodeService → BaseNode.onFilePatch after an Edit/Write tool_use.
   * Shape mirrors `FilePatchInfo` from `agent/util/linePatch.ts` — kept
   * structural here to avoid a cross-layer import in the registry file.
   */
  filePatch?: {
    path:  string;
    stat:  { added: number; removed: number };
    hunks: Array<{
      lines: Array<{
        n:    number;
        text: string;
        op:   'add' | 'remove' | 'context';
      }>;
    }>;
    revertMeta?:
      | { op: 'edit';  path: string; oldString: string; newString: string }
      | { op: 'write'; path: string; oldContent: string };
  };
}

export interface AgentRegistryEntry {
  isRunning: boolean;

  agentId:   string;
  agentName: string;

  templateId: PersonaTemplateId;
  emotion:    PersonaEmotion;

  status:          PersonaStatus;
  tokensPerSecond: number;
  totalTokensUsed: number;
  temperature:     number;

  messages: ChatMessage[];
  loading:  boolean;
}

export class AgentPersonaRegistry {
  private readonly backgroundAgentId = 'heartbeat';
  private readonly activeAgentListeners = new Set<(agent: AgentRegistryEntry | undefined) => void>();

  private readonly personaServices = new Map<string, AgentPersonaService>();

  readonly state = reactive<{ agents: AgentRegistryEntry[]; activeAgentId: string }>({
    agents: [
      {
        isRunning:       true,
        agentId:         'sulla-desktop',
        agentName:       'Sulla',
        templateId:      'glass-core',
        emotion:         'calm',
        status:          'online',
        tokensPerSecond: 847,
        totalTokensUsed: 0,
        temperature:     0.7,
        messages:        [],
        loading:         false,
      },
      {
        isRunning:       true,
        agentId:         'heartbeat',
        agentName:       'Heartbeat',
        templateId:      'terminal',
        emotion:         'focus',
        status:          'idle',
        tokensPerSecond: 120,
        totalTokensUsed: 0,
        temperature:     0.2,
        messages:        [],
        loading:         false,
      },
    ],
    activeAgentId: 'sulla-desktop',
  });

  constructor() {}

  /**
   * Get or create a persona service.
   * @param agentId  The WebSocket channel / agent ID (e.g. 'sulla-desktop')
   * @param tabId    Optional tab identifier. When provided a separate persona
   *                 instance is created per tab so each tab has its own messages,
   *                 threadId, and localStorage scope while sharing the same WS channel.
   */
  getOrCreatePersonaService(agentId: string, tabId?: string): AgentPersonaService {
    const key = tabId ? `${ agentId }_${ tabId }` : agentId;
    if (!this.personaServices.has(key)) {
      const agentData = this.state.agents.find(a => a.agentId === agentId);
      const service = new AgentPersonaService(this, agentData, agentId, tabId);
      this.personaServices.set(key, service);
    }
    return this.personaServices.get(key)!;
  }

  /** Release renderer-owned state for a genuinely closed tab. */
  release(agentId: string, tabId: string): boolean {
    const key = `${ agentId }_${ tabId }`;
    const service = this.personaServices.get(key);
    if (!service) return false;
    service.stopListening();
    this.personaServices.delete(key);
    return true;
  }

  getPersonaService(agentId: string): AgentPersonaService | undefined {
    return this.personaServices.get(agentId);
  }

  getActivePersonaService(): AgentPersonaService | undefined {
    return this.getPersonaService(this.state.activeAgentId);
  }

  readonly visibleAgents = computed(() => this.state.agents.filter(a => a.isRunning));
  readonly activeAgent = computed(() =>
    this.state.agents.find(a => a.agentId === this.state.activeAgentId) || this.state.agents[0],
  );

  setActiveAgent(agentId: string): void {
    if (this.state.agents.some(a => a.agentId === agentId)) {
      this.state.activeAgentId = agentId;
      this.notifyActiveAgentListeners();
    }
  }

  onActiveAgentChange(listener: (agent: AgentRegistryEntry | undefined) => void): () => void {
    this.activeAgentListeners.add(listener);
    listener(this.activeAgent.value);
    return () => this.activeAgentListeners.delete(listener);
  }

  private notifyActiveAgentListeners(): void {
    const agent = this.activeAgent.value;
    this.activeAgentListeners.forEach(l => { try { l(agent) } catch {} });
  }

  setAgentRunning(agentId: string, isRunning: boolean): void {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    if (!agent) {
      return;
    }
    agent.isRunning = isRunning;

    if (!isRunning && this.state.activeAgentId === agentId) {
      const next = this.visibleAgents.value[0];
      this.state.activeAgentId = next?.agentId || '';
      this.notifyActiveAgentListeners();
      return;
    }

    if (isRunning && this.state.activeAgentId === '') {
      this.state.activeAgentId = agentId;
      this.notifyActiveAgentListeners();
    }
  }

  pushMessage(agentId: string, message: ChatMessage): void {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    if (agent) {
      agent.messages.push(message);
    }
  }

  setLoading(agentId: string, loading: boolean): void {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    if (agent) {
      agent.loading = loading;
    }
  }

  updateMessage(agentId: string, messageId: string, update: Partial<ChatMessage>): boolean {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    if (!agent) return false;
    const idx = agent.messages.findIndex(m => m.id === messageId);
    if (idx < 0) return false;
    agent.messages[idx] = { ...agent.messages[idx], ...update };
    return true;
  }

  findMessageIndex(agentId: string, messageId: string): number {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    return agent?.messages.findIndex(m => m.id === messageId) ?? -1;
  }

  getMessage(agentId: string, index: number): ChatMessage | undefined {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    return agent?.messages[index];
  }

  setMessage(agentId: string, index: number, message: ChatMessage): void {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    if (agent && index >= 0 && index < agent.messages.length) {
      agent.messages[index] = message;
    }
  }

  isLoading(agentId: string): boolean {
    const agent = this.state.agents.find(a => a.agentId === agentId);
    return agent?.loading ?? false;
  }

  setHeartbeatEnabled(enabled: boolean): void {
    this.setAgentRunning(this.backgroundAgentId, enabled);
  }

  upsertAgent(agent: AgentRegistryEntry): void {
    const idx = this.state.agents.findIndex(a => a.agentId === agent.agentId);
    if (idx >= 0) {
      this.state.agents[idx] = agent;
      return;
    }
    this.state.agents.push({
      ...agent,
      totalTokensUsed: agent.totalTokensUsed ?? 0,
    });
  }

  removeAgent(agentId: string): void {
    const idx = this.state.agents.findIndex(a => a.agentId === agentId);
    if (idx < 0) {
      return;
    }
    this.state.agents.splice(idx, 1);
    if (this.state.activeAgentId === agentId) {
      this.state.activeAgentId = this.state.agents[0]?.agentId || '';
      this.notifyActiveAgentListeners();
    }
  }
}

let instance: AgentPersonaRegistry | null = null;
export function getAgentPersonaRegistry(): AgentPersonaRegistry {
  if (!instance) instance = new AgentPersonaRegistry();
  return instance;
}
