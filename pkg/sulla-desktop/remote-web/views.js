// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ThreadStateIcons } from './stateIcons.js?v=37';
import { TranscriptFormatter } from './transcript.js?v=37';

export class RemoteViewsRenderer {
  constructor(transcript = new TranscriptFormatter(), heartbeat = null) {
    this.icons = new ThreadStateIcons();
    this.transcript = transcript;
    this.heartbeat = heartbeat;
  }
  escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  renderTopBar(state) {
    const dotClass = !state.authenticated ? 'warn' : state.wsConnected ? 'ok' : 'bad';
    const label = !state.authenticated ? 'Not paired' : state.wsConnected ? 'Tailscale Live' : 'Reconnecting…';
    return `
      <header class="topbar">
        <div class="brand">
          <img src="/icon-192.png" alt="Sulla" />
          <span>Sulla Remote</span>
        </div>
        <button class="status-pill" data-action="toggle-settings" title="Tailscale status & configuration">
          <span class="dot ${ dotClass }"></span>
          <span>${ this.escapeHtml(label) }</span>
        </button>
      </header>
    `;
  }

  renderConnectView(state) {
    const ts = state.authInfo?.tailscale;
    const viaHttps = Boolean(ts?.viaHttps || window.location.protocol === 'https:');
    const login = ts?.callerLogin || null;
    const loginMatched = ts ? Boolean(ts.loginMatched) : true;
    const defaultName = state.deviceNameInput || this.guessDeviceName();

    return `
      ${ this.renderTopBar(state) }
      <main class="panel-scroll">
        <section class="card">
          <h2>Connect to Sulla Desktop</h2>
          <p>Pair this phone with your Mac over your private Tailscale tailnet. Scan the QR code in Sulla Desktop Settings → Remote Access (Tailscale), or enter the pairing code below.</p>
          ${ state.error ? `<div class="error-banner">${ this.escapeHtml(state.error) }</div>` : '' }
          ${ state.notice ? `<div class="ok-banner">${ this.escapeHtml(state.notice) }</div>` : '' }

          <div class="check-row">
            <div>
              <div class="check-title">Tailscale HTTPS Route</div>
              <div class="check-sub">${ this.escapeHtml(window.location.origin) }</div>
            </div>
            <span class="badge ${ viaHttps ? 'ok' : 'warn' }">${ viaHttps ? 'HTTPS Ready' : 'Local HTTP' }</span>
          </div>
          <div class="check-row">
            <div>
              <div class="check-title">Tailscale Identity</div>
              <div class="check-sub">${ this.escapeHtml(login || 'Waiting for Tailscale Serve header') }</div>
            </div>
            <span class="badge ${ loginMatched ? 'ok' : 'bad' }">${ loginMatched ? (login ? 'Verified' : 'Direct') : 'Blocked' }</span>
          </div>

          <form data-form="pair">
            <div class="field">
              <label for="pair-device">Device label</label>
              <input id="pair-device" name="deviceName" type="text" value="${ this.escapeHtml(defaultName) }" placeholder="Seth's iPhone" required />
            </div>
            <div class="field" style="margin-top:10px;">
              <label for="pair-token">Pairing code (auto-filled from QR)</label>
              <input id="pair-token" name="token" type="password" value="${ this.escapeHtml(state.pairTokenInput || '') }" placeholder="Paste pairing token from Desktop" required />
            </div>
            <div class="row-actions" style="margin-top:12px;">
              <button class="btn primary" type="submit" ${ state.busy ? 'disabled' : '' }>
                ${ state.busy ? 'Pairing…' : 'Pair & Verify Connection' }
              </button>
              <button class="btn" type="button" data-action="recheck-auth">Re-check Tailscale</button>
            </div>
          </form>
        </section>
        <section class="card">
          <h3>Thread Display Detail</h3>
          <p>Match Sulla Desktop's transcript density. Standard hides tool calls ("running command", "editing a file") while keeping live activity indicators visible.</p>
          ${ this.transcript.renderDetailControl(state.detailLevel || 'standard', false) }
        </section>

        ${ this.icons.renderLegendCard() }
        ${ this.renderInstallCard(state) }
      </main>
    `;
  }

  renderSettingsView(state) {
    const d = state.diagnostics;
    const ping = state.lastPing;
    const agents = state.agents || [];
    const defaultAgent = state.config?.defaultAgentId || 'sulla-desktop';
    const deviceName = state.config?.deviceName || state.session?.deviceName || 'Mobile Device';

    return `
      ${ this.renderTopBar(state) }
      <main class="panel-scroll">
        <div class="row-actions">
          <button class="btn" data-action="close-settings">← Back to Chats</button>
          <button class="btn primary" data-action="run-diagnostics" ${ state.busy ? 'disabled' : '' }>
            ${ state.busy ? 'Checking…' : 'Confirm Tailscale & Sulla' }
          </button>
          <button class="btn" data-action="refresh-pwa">↻ Refresh App (v37)</button>
        </div>

        ${ state.error ? `<div class="error-banner">${ this.escapeHtml(state.error) }</div>` : '' }
        ${ state.notice ? `<div class="ok-banner">${ this.escapeHtml(state.notice) }</div>` : '' }

        <section class="card">
          <h3>Connection Confirmation</h3>
          <div class="check-row">
            <div>
              <div class="check-title">1. Tailscale HTTPS & Identity</div>
              <div class="check-sub">${ this.escapeHtml(d?.tailscale?.dnsName ? `${ d.tailscale.dnsName }:${ d.tailscale.servePort } · ${ d.tailscale.callerLogin || 'loopback' }` : 'Run check to verify') }</div>
            </div>
            <span class="badge ${ d?.tailscale?.viaHttps && d?.tailscale?.loginMatched ? 'ok' : d ? 'warn' : 'warn' }">
              ${ d ? (d.tailscale.viaHttps && d.tailscale.loginMatched ? 'Verified' : 'Check') : 'Pending' }
            </span>
          </div>
          <div class="check-row">
            <div>
              <div class="check-title">2. Paired Device Session</div>
              <div class="check-sub">${ this.escapeHtml(d?.session?.deviceName || deviceName) }</div>
            </div>
            <span class="badge ${ d?.session?.authenticated ? 'ok' : 'warn' }">${ d?.session?.authenticated ? 'Active' : 'Pending' }</span>
          </div>
          <div class="check-row">
            <div>
              <div class="check-title">3. Sulla Desktop & Agent Runtime</div>
              <div class="check-sub">${ d ? `${ this.escapeHtml(d.desktopHost) } · Postgres ${ d.runtime.postgresReady ? 'OK' : 'starting' } · WS Hub ${ d.runtime.wsHubConnected ? 'OK' : 'offline' } · ${ d.runtime.openChatTabs } open tab(s)` : 'Run check to verify' }</div>
            </div>
            <span class="badge ${ d?.runtime?.postgresReady && d?.runtime?.wsHubConnected ? 'ok' : 'warn' }">
              ${ d ? (d.runtime.postgresReady && d.runtime.wsHubConnected ? 'Healthy' : 'Degraded') : 'Pending' }
            </span>
          </div>
          <div class="check-row">
            <div>
              <div class="check-title">4. Real-Time WebSocket Stream</div>
              <div class="check-sub">${ ping?.ok ? `Round-trip ${ ping.rttMs } ms` : (state.wsConnected ? 'Connected' : 'Disconnected') }</div>
            </div>
            <span class="badge ${ state.wsConnected ? 'ok' : 'bad' }">${ state.wsConnected ? (ping?.ok ? `${ ping.rttMs }ms` : 'Open') : 'Offline' }</span>
          </div>
          ${ state.lastSyncSummary ? `<div class="check-sub" style="margin-top:8px;word-break:break-word;">Last sync (${ this.escapeHtml(state.detailLevel || 'standard') }): ${ this.escapeHtml(state.lastSyncSummary) }</div>` : '' }
        </section>

        <section class="card">
          <h3>Configure Sulla Remote</h3>
          <form data-form="config">
            <div class="field">
              <label for="cfg-device">This device name</label>
              <input id="cfg-device" name="deviceName" type="text" value="${ this.escapeHtml(deviceName) }" />
            </div>
            <div class="field" style="margin-top:10px;">
              <label for="cfg-agent">Default agent for new chat threads</label>
              <select id="cfg-agent" name="defaultAgentId">
                ${ agents.map(a => `<option value="${ this.escapeHtml(a.id) }" ${ a.id === defaultAgent ? 'selected' : '' }>${ this.escapeHtml(a.name) }</option>`).join('') }
              </select>
            </div>
            <div class="row-actions" style="margin-top:12px;">
              <button class="btn primary" type="submit">Save Configuration</button>
              <button class="btn danger" type="button" data-action="logout">Unpair This Device</button>
            </div>
          </form>
        </section>

        <section class="card">
          <h3>Thread Display Detail</h3>
          <p>Match Sulla Desktop's transcript density. Standard hides tool calls ("running command", "editing a file") while keeping live activity indicators visible.</p>
          ${ this.transcript.renderDetailControl(state.detailLevel || 'standard', false) }
        </section>

        ${ this.icons.renderLegendCard() }
        ${ this.renderInstallCard(state) }
      </main>
    `;
  }

  buildChatParts(state) {
    const tabs = state.tabs || [];
    const activeTab = tabs.find(t => t.tabId === state.selectedTabId) || null;
    const threadId = state.selectedThreadId;
    const messages = state.messagesByThread.get(threadId) || [];
    const streaming = state.streamingByThread.get(threadId) || '';
    const activity = state.activityByThread.get(threadId) || '';
    const running = Boolean(activeTab?.running || state.runningThreads.has(threadId));
    const dismissed = state.dismissedDecisionIds;
    const activeIds = new Set([...(activeTab ? this.icons.tabIds(activeTab) : []), ...(threadId ? [threadId] : [])]);
    const decisions = activeIds.size
      ? (state.decisions || []).filter(d =>
        (!dismissed || !dismissed.has(d.id)) &&
        (activeIds.has(d.conversationId) || (d.displayConversationId && activeIds.has(d.displayConversationId))),
      )
      : [];

    const tabItemsHtml = tabs.length
      ? tabs.map((t) => {
        const st = this.icons.resolveState(t, state);
        const label = this.icons.resolveLabel(t, state, st);
        const isActive = t.tabId === state.selectedTabId;
        return `
          <button type="button" class="tab-dropdown-item ${ isActive ? 'active' : '' }" data-action="select-tab" data-tab-id="${ this.escapeHtml(t.tabId) }">
            ${ this.icons.renderIcon(st, label) }
            <span class="tab-dropdown-text">
              <span class="tab-dropdown-title">${ this.escapeHtml(t.title || 'New chat') }</span>
              <span class="tab-dropdown-sub">${ this.escapeHtml(label) }</span>
            </span>
            ${ isActive ? '<span class="tab-dropdown-check">✓</span>' : '' }
          </button>
        `;
      }).join('')
      : '<div class="empty-state" style="padding:14px;">No open chat tabs</div>';
    const detailLevel = state.detailLevel || 'standard';
    const visibleMessages = this.transcript.filterMessages(messages, detailLevel);
    const showStream = detailLevel !== 'brief' && Boolean(streaming);
    const activeState = activeTab ? this.icons.resolveState(activeTab, state) : 'idle';
    const activeStateLabel = activeTab ? this.icons.resolveLabel(activeTab, state, activeState) : '';
    const statusReport = state.statusReportByThread?.get(threadId) || '';
    const strip = this.transcript.resolveStatusStrip({
      detailLevel,
      rawActivity:  activity,
      activeState,
      activeStateLabel,
      statusDetail: activeTab?.statusDetail || '',
      statusReport,
      running,
      msgCount:     visibleMessages.length,
    });
    const hideDuplicateNeedsInput = decisions.length > 0 && !running && activeState === 'needs_you' && !statusReport;
    const activityBarHtml = strip.visible && !hideDuplicateNeedsInput
      ? `<div class="activity-row"><span class="activity-left">${ this.icons.renderIcon(strip.tone, strip.label) }<span id="activity-bar-main" class="activity-main">${ this.escapeHtml(strip.label) }</span>${ strip.detail ? `<span class="activity-detail">· ${ this.escapeHtml(strip.detail) }</span>` : '' }</span><span class="activity-meta">${ this.escapeHtml(strip.meta) }</span></div>`
      : '';

    const expandedId = state.expandedMessageId || null;
    const decisionsById = new Map(decisions.map(d => [d.id, d]));
    const transcriptHtml = visibleMessages.length || showStream
      ? [
        ...visibleMessages.map(m => this.renderTranscriptEntry(m, detailLevel, expandedId, decisionsById, state)),
        `<div id="transcript-streaming" class="msg assistant md streaming" ${ showStream ? '' : 'style="display:none;"' }>${ showStream ? this.transcript.renderMarkdown(streaming) : '' }</div>`,
      ].join('')
      : `<div class="empty-state">${ threadId ? 'Send a message to start or continue this chat thread. Everything stays synced with Sulla Desktop.' : 'Select an open chat tab above or tap + New.' }</div><div id="transcript-streaming" class="msg assistant md streaming" style="display:none;"></div>`;

    const decisionsDockHtml = this.renderDecisionsDock(decisions, state);
    const headerHtml = `
      ${ this.renderTopBar(state) }
      <div class="tab-picker-bar">
        <button type="button" class="tab-picker-btn" data-action="toggle-tab-picker" aria-expanded="${ state.tabPickerOpen ? 'true' : 'false' }">
          ${ this.icons.renderIcon(activeState, activeStateLabel) }
          <span class="tab-picker-meta">
            <span class="tab-picker-btn-label">${ this.escapeHtml(activeTab?.title || 'Select chat tab') }</span>
            ${ activeTab ? `<span class="tab-picker-btn-sub">${ this.escapeHtml(activeStateLabel) }</span>` : '' }
          </span>
          <span class="tab-select-chev" aria-hidden="true">${ state.tabPickerOpen ? '▴' : '▾' }</span>
        </button>
        <button type="button" class="new-chat-btn" data-action="new-chat" aria-label="New chat thread" title="New chat thread">+</button>
      </div>
      ${ state.tabPickerOpen ? `
        <div class="tab-dropdown-backdrop" data-action="close-tab-picker"></div>
        <div class="tab-dropdown-menu" role="dialog" aria-label="Threads and controls">
          <div class="tab-dropdown-section-label">Open Threads</div>
          <div class="tab-dropdown-list" role="listbox" aria-label="Open chat tabs">${ tabItemsHtml }</div>
          ${ activeTab ? `
            <div class="tab-dropdown-divider"></div>
            <div class="tab-dropdown-section-label">This Thread</div>
            <div class="tab-dropdown-controls">
              <div class="tab-popover-row"><span class="tab-popover-label">View</span>${ this.transcript.renderDetailControl(detailLevel, true) }</div>
              <div class="tab-popover-row"><span class="tab-popover-label">Text</span>${ this.transcript.renderTextSizeControl(state.fontSize) }</div>
              ${ this.heartbeat ? this.heartbeat.renderDropdownRow(state) : '' }
              <div class="tab-popover-row tab-popover-actions">
                <button class="mini-btn" data-action="focus-tab" data-tab-id="${ this.escapeHtml(activeTab.tabId) }">Focus Mac</button>
                <button class="mini-btn" data-action="rename-tab" data-tab-id="${ this.escapeHtml(activeTab.tabId) }">Rename</button>
                <button class="mini-btn danger" data-action="close-tab" data-tab-id="${ this.escapeHtml(activeTab.tabId) }">Close Thread</button>
              </div>
            </div>
          ` : '' }
        </div>
      ` : '' }
      ${ state.error ? `<div class="error-banner" style="margin:8px 12px 0;">${ this.escapeHtml(state.error) }</div>` : '' }
    `;
    const bodyHtml = `
      <section id="transcript" class="transcript">${ transcriptHtml }<div id="transcript-end" class="transcript-end"></div></section>
      <button id="jump-bottom-btn" type="button" class="jump-bottom-btn ${ state.showJumpBottom ? '' : 'hidden' }" data-action="scroll-bottom" aria-label="Jump to latest message">↓ Latest</button>
    `;
    const hbBtnHtml = this.heartbeat ? this.heartbeat.renderComposerButton(state) : '';
    const replyChipHtml = state.replyToExcerpt
      ? `<div class="reply-chip" role="status" aria-label="Replying to message"><span class="reply-chip-text"><strong>Replying to</strong> ${ this.escapeHtml(String(state.replyToExcerpt).replace(/\s+/g, ' ').trim()) }</span><button type="button" class="reply-chip-clear" data-action="clear-reply" aria-label="Cancel reply">✕</button></div>`
      : '';
    const composerActionsHtml = `${ running ? '<button class="btn danger" type="button" data-action="stop-run">Stop</button>' : '' }<button class="btn primary" type="submit">${ running ? 'Inject' : 'Send' }</button>`;
    const sheetHtml = this.heartbeat ? this.heartbeat.renderSheet(state) : '';
    return { headerHtml, bodyHtml, decisionsDockHtml, activityBarHtml, hbBtnHtml, replyChipHtml, composerActionsHtml, sheetHtml, running };
  }

  renderChatWorkspace(state) {
    const p = this.buildChatParts(state);
    return `
      <div id="chat-header-slot">${ p.headerHtml }</div>
      <div id="chat-body-slot" class="transcript-wrap">${ p.bodyHtml }</div>
      <div id="decisions-slot">${ p.decisionsDockHtml }</div>
      <div id="activity-bar" class="activity-bar" ${ p.activityBarHtml ? '' : 'style="display:none;"' }>${ p.activityBarHtml }</div>
      <div id="reply-chip-slot">${ p.replyChipHtml }</div>
      <form class="composer" data-form="send">
        <span id="hb-slot">${ p.hbBtnHtml }</span>
        <textarea id="composer-input" name="content" rows="1" placeholder="${ p.running ? 'Follow up…' : 'Message Sulla…' }"></textarea>
        <span id="composer-actions-slot" class="composer-actions">${ p.composerActionsHtml }</span>
      </form>
      <div id="hb-sheet-slot">${ p.sheetHtml }</div>
    `;
  }

  renderTranscriptEntry(msg, detailLevel, expandedId, decisionsById, state) {
    if (msg.kind === 'tool_question' || msg.kind === 'tool_approval') {
      const decisionId = msg.kind === 'tool_question' ? msg.questionId : msg.approvalId;
      const live = decisionId ? decisionsById.get(decisionId) : null;
      const anchorAttr = decisionId ? ` data-decision-anchor="${ this.escapeHtml(decisionId) }"` : '';
      if (live) {
        return `<div class="inline-decision-wrap"${ anchorAttr }>${ this.renderDecisionCard(live, state) }</div>`;
      }
      return `<div class="inline-decision-wrap settled"${ anchorAttr }>${ this.renderSettledDecisionCard(msg) }</div>`;
    }
    return this.transcript.renderMessage(msg, detailLevel, expandedId);
  }

  renderSettledDecisionCard(msg) {
    const isQuestion = msg.kind === 'tool_question';
    const rawStatus = String(msg.status || '').toLowerCase();
    const statusLabel = rawStatus === 'answered'
      ? 'Answered'
      : rawStatus === 'approved'
        ? 'Approved'
        : rawStatus === 'denied'
          ? 'Denied'
          : rawStatus === 'timed_out' || rawStatus === 'expired'
            ? 'Expired'
            : rawStatus === 'dismissed'
              ? 'Dismissed'
              : (isQuestion ? 'Question' : 'Approval');
    const title = isQuestion
      ? (Array.isArray(msg.questions) && msg.questions[0]?.question ? msg.questions[0].question : (msg.content || 'Question from Sulla'))
      : (msg.title || msg.content || 'Approval required');
    const answersHtml = isQuestion && Array.isArray(msg.answers) && msg.answers.length
      ? `<div class="decision-settled-answers">${ msg.answers.map(a => {
        const picked = Array.isArray(a?.selected) ? a.selected.join(', ') : '';
        return `<div class="decision-settled-answer"><strong>${ this.escapeHtml(a?.question || 'Answer') }</strong><span>${ this.escapeHtml(picked || 'No selection') }</span></div>`;
      }).join('') }</div>`
      : '';
    return `
      <div class="decision-card settled${ isQuestion ? ' question' : '' }">
        <div class="decision-settled-head">
          <span class="decision-kind">${ this.escapeHtml(isQuestion ? 'Question from Sulla' : 'Approval Request') }</span>
          <span class="decision-status-pill ${ this.escapeHtml(rawStatus || 'closed') }">${ this.escapeHtml(statusLabel) }</span>
        </div>
        <div class="q-prompt">${ this.escapeHtml(title) }</div>
        ${ !isQuestion && msg.reason ? `<p>${ this.escapeHtml(msg.reason) }</p>` : '' }
        ${ answersHtml }
      </div>
    `;
  }

  renderDecisionsDock(decisions, state) {
    if (!decisions.length) return '';
    const expanded = Boolean(state.decisionsExpanded);
    const newest = decisions[decisions.length - 1];
    const countText = decisions.length === 1
      ? (newest.kind === 'approval' ? 'Approval needed' : 'Question from Sulla')
      : `${ decisions.length } pending questions`;
    const preview = newest?.title ? String(newest.title).replace(/\s+/g, ' ').trim() : '';
    const drawerHtml = expanded
      ? `<div class="decisions-drawer">${ decisions.map(d => this.renderDecisionCard(d, state)).join('') }</div>`
      : '';
    return `
      <div class="decisions-dock">
        <div class="decisions-bar ${ expanded ? 'open' : '' }">
          <button type="button" class="decisions-bar-toggle" data-action="toggle-decisions" aria-expanded="${ expanded ? 'true' : 'false' }">
            <span class="decisions-pill">${ decisions.length }</span>
            <span class="decisions-bar-text">
              <span class="decisions-bar-title">${ this.escapeHtml(countText) }</span>
              ${ preview ? `<span class="decisions-bar-sub">${ this.escapeHtml(preview) }</span>` : '' }
            </span>
            <span class="decisions-bar-cta">${ expanded ? 'Hide ▴' : 'Answer ▾' }</span>
          </button>
          ${ expanded && decisions.length > 1 ? '<button type="button" class="mini-btn" data-action="dismiss-all-decisions">Hide All</button>' : '' }
        </div>
        ${ drawerHtml }
      </div>
    `;
  }

  renderDecisionCard(d, state) {
    if (d.kind === 'question') {
      const questions = Array.isArray(d.questions) && d.questions.length
        ? d.questions
        : [{ question: d.title, options: [], freeText: true }];
      const draft = state.questionAnswers.get(d.id) || {};
      const blocks = questions.map((q, qi) => {
        const picked = Array.isArray(draft[qi]?.selected) ? draft[qi].selected : [];
        const customText = typeof draft[qi]?.custom === 'string' ? draft[qi].custom : '';
        const optsHtml = (Array.isArray(q.options) ? q.options : []).map((rawOpt) => {
          const label = typeof rawOpt === 'string' ? rawOpt : String(rawOpt?.label ?? '');
          const desc = typeof rawOpt === 'object' && rawOpt?.description ? String(rawOpt.description) : '';
          const isSelected = picked.includes(label);
          return `
            <button type="button" class="q-opt ${ isSelected ? 'selected' : '' }"
              data-action="pick-question-option"
              data-id="${ this.escapeHtml(d.id) }"
              data-qi="${ qi }"
              data-multi="${ q.multiSelect ? '1' : '0' }"
              data-option="${ this.escapeHtml(label) }">
              <span class="q-opt-label">${ isSelected ? '✓ ' : '' }${ this.escapeHtml(label) }</span>
              ${ desc ? `<span class="q-opt-desc">${ this.escapeHtml(desc) }</span>` : '' }
            </button>
          `;
        }).join('');

        return `
          <div class="q-block">
            ${ q.header ? `<div class="q-header">${ this.escapeHtml(q.header) }</div>` : '' }
            <div class="q-prompt">${ this.escapeHtml(q.question || d.title) }</div>
            ${ optsHtml ? `<div class="q-options">${ optsHtml }</div>` : '' }
            <input class="q-custom-input" type="text"
              data-question-custom="1"
              data-id="${ this.escapeHtml(d.id) }"
              data-qi="${ qi }"
              value="${ this.escapeHtml(customText) }"
              placeholder="${ optsHtml ? 'Or type a custom answer…' : 'Type your answer…' }" />
          </div>
        `;
      }).join('');

      return `
        <div class="decision-card question">
          <div class="decision-kind">Question from Sulla</div>
          ${ blocks }
          <div class="decision-actions">
            <button type="button" class="btn primary" data-action="submit-question" data-id="${ this.escapeHtml(d.id) }" data-conv="${ this.escapeHtml(d.conversationId) }">Submit Answer</button>
            <button type="button" class="btn" data-action="dismiss-decision" data-id="${ this.escapeHtml(d.id) }">Hide</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="decision-card">
        <div class="decision-kind">Approval Required</div>
        <h4>${ this.escapeHtml(d.title) }</h4>
        ${ d.description ? `<p>${ this.escapeHtml(d.description) }</p>` : '' }
        <div class="decision-actions">
          <button type="button" class="btn primary" data-action="resolve-decision" data-id="${ this.escapeHtml(d.id) }" data-conv="${ this.escapeHtml(d.conversationId) }" data-decision="approved">Approve</button>
          <button type="button" class="btn danger" data-action="resolve-decision" data-id="${ this.escapeHtml(d.id) }" data-conv="${ this.escapeHtml(d.conversationId) }" data-decision="denied">Deny</button>
        </div>
      </div>
    `;
  }

  renderInstallCard(state) {
    const standalone = window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (standalone) {
      return `
        <section class="card">
          <h3>Installed App Mode</h3>
          <p>Sulla Remote is installed on your Home Screen and running in standalone mode.</p>
          <div class="row-actions"><button class="btn" data-action="refresh-pwa">↻ Refresh App & Clear Cache</button></div>
        </section>
      `;
    }
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    return `
      <section class="card">
        <h3>Install as Mobile App</h3>
        <p>${ isIos
          ? 'In Safari, tap the Share button and choose “Add to Home Screen” to install Sulla Remote as a full-screen app.'
          : 'Install Sulla Remote to your Home Screen for full-screen mobile access over Tailscale.' }</p>
        ${ state.deferredInstallPrompt ? '<div class="row-actions"><button class="btn primary" data-action="install-pwa">Install App</button></div>' : '' }
      </section>
    `;
  }

  guessDeviceName() {
    const ua = navigator.userAgent;
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/Android/i.test(ua)) return 'Android Phone';
    return 'Mobile Browser';
  }
}
