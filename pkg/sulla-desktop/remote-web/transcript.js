// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Projects and formats chat transcript messages to match Sulla Desktop's
 * Brief, Standard (default), and Detailed reporting views.
 */
export class TranscriptFormatter {
  constructor() {
    this.storageKey = 'sulla_remote_detail_level';
    this.fontSizeKey = 'sulla_remote_font_size';
    this.minFontSize = 11;
    this.maxFontSize = 23;
    this.fontStep = 2;
    this.standardKinds = new Set(['user', 'sulla', 'streaming', 'html', 'proactive', 'assistant', 'error', 'notice']);
    this.traceKinds = new Set(['tool', 'thinking', 'heartbeat', 'memory', 'channel', 'patch', 'citation', 'subagent', 'subagent_exchange']);
    this.traceLabels = {
      tool:              'Tool',
      thinking:          'Thinking',
      heartbeat:         'Heartbeat',
      memory:            'Memory',
      channel:           'Agent',
      patch:             'Change',
      citation:          'Source',
      subagent:          'Agent',
      subagent_exchange: 'Handoff',
    };
  }

  loadDetailLevel() {
    try {
      const saved = window.localStorage.getItem(this.storageKey);
      if (saved === 'brief' || saved === 'standard' || saved === 'detailed') return saved;
    } catch { /* ignore */ }
    return 'standard';
  }

  saveDetailLevel(level) {
    const valid = (level === 'brief' || level === 'standard' || level === 'detailed') ? level : 'standard';
    try { window.localStorage.setItem(this.storageKey, valid); } catch { /* ignore */ }
    return valid;
  }

  loadFontSize() {
    try {
      const n = Number(window.localStorage.getItem(this.fontSizeKey));
      if (Number.isFinite(n) && n >= this.minFontSize && n <= this.maxFontSize) return this.applyFontSize(n);
    } catch { /* ignore */ }
    return this.applyFontSize(15);
  }

  adjustFontSize(current, delta) {
    const next = Math.min(this.maxFontSize, Math.max(this.minFontSize, Number(current || 15) + delta * this.fontStep));
    try { window.localStorage.setItem(this.fontSizeKey, String(next)); } catch { /* ignore */ }
    return this.applyFontSize(next);
  }

  applyFontSize(px) {
    if (typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--chat-font-size', `${ px }px`);
      const downBtn = document.querySelector('[data-action="text-size-down"]');
      const upBtn = document.querySelector('[data-action="text-size-up"]');
      const valEl = document.getElementById('text-size-val');
      if (downBtn) downBtn.disabled = px <= this.minFontSize;
      if (upBtn) upBtn.disabled = px >= this.maxFontSize;
      if (valEl) valEl.textContent = `${ px }px`;
    }
    return px;
  }

  renderTextSizeControl(fontSize) {
    const px = Number(fontSize || 15);
    return `
      <span class="text-size-ctrl" role="group" aria-label="Chat text size">
        <button type="button" class="mini-btn size-btn" data-action="text-size-down" ${ px <= this.minFontSize ? 'disabled' : '' } aria-label="Decrease text size">−</button>
        <span id="text-size-val" class="text-size-val">${ px }px</span>
        <button type="button" class="mini-btn size-btn" data-action="text-size-up" ${ px >= this.maxFontSize ? 'disabled' : '' } aria-label="Increase text size">+</button>
      </span>
    `;
  }

  escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  cleanContent(value) {
    return String(value ?? '')
      .replace(/<\/?(?:AGENT_CONTINUE|AGENT_DONE|AGENT_WAIT|SULLA_INTERNAL)[^>]*>/gi, '')
      .replace(/⟦SULLA_A2A:[\s\S]*?⟧/g, '')
      .trim();
  }

  messagesFingerprint(messages, running, streaming) {
    const list = messages || [];
    const last = list.length ? list[list.length - 1] : null;
    return `${ list.length }|${ list[0]?.id || '' }|${ last?.id || '' }|${ String(last?.content || '').length }|${ running ? 1 : 0 }|${ String(streaming || '').length }`;
  }

  filterMessages(messages, detailLevel) {
    const nonEmpty = (messages || [])
      .map(m => (m ? { ...m, content: this.cleanContent(m.content) } : null))
      .filter(m => m && m.content.length > 0);
    if (detailLevel === 'detailed') {
      return nonEmpty.filter(m => this.standardKinds.has(m.kind) || this.traceKinds.has(m.kind) || m.role === 'user' || m.role === 'assistant');
    }

    const standard = nonEmpty.filter((m) => {
      if (this.traceKinds.has(m.kind) || m.role === 'tool') return false;
      if (m.kind === 'tool_approval' || m.kind === 'tool_question') return false;
      return this.standardKinds.has(m.kind) || m.role === 'user' || m.role === 'assistant';
    });

    if (detailLevel === 'standard') return standard;
    return this.selectBriefMessages(standard);
  }

  selectBriefMessages(messages) {
    const out = [];
    let turnReplies = [];
    const flushTurn = () => {
      if (!turnReplies.length) return;
      out.push(turnReplies[turnReplies.length - 1]);
      turnReplies = [];
    };

    for (const msg of messages) {
      if (msg.kind === 'user' || msg.role === 'user' || msg.kind === 'error') {
        flushTurn();
        out.push(msg);
      } else if (msg.kind === 'proactive' && msg.agentReporting === 'brief') {
        flushTurn();
        out.push(msg);
      } else if (msg.role === 'assistant' || msg.kind === 'sulla' || msg.kind === 'html' || msg.kind === 'proactive') {
        if (msg.kind === 'streaming') continue;
        if (msg.agentReporting === 'brief' || msg.replyDisposition === 'final') {
          turnReplies = [];
          out.push(msg);
        } else {
          turnReplies.push(msg);
        }
      }
    }
    flushTurn();
    return out;
  }

  renderMessage(msg, detailLevel) {
    if (this.traceKinds.has(msg.kind) || msg.role === 'tool') {
      if (detailLevel !== 'detailed') return '';
      const tag = this.traceLabels[msg.kind] || 'Activity';
      const firstLine = msg.content.trim().split('\n')[0].slice(0, 180);
      return `<div class="trace-row"><span class="trace-tag">${ this.escapeHtml(tag) }</span><span class="trace-text">${ this.escapeHtml(firstLine) }</span></div>`;
    }
    if (msg.kind === 'error') {
      return `<div class="msg error">${ this.escapeHtml(msg.content) }</div>`;
    }
    if (msg.kind === 'notice') {
      return `<div class="msg system">${ this.escapeHtml(msg.content) }</div>`;
    }
    if (msg.role === 'user' || msg.kind === 'user') {
      return `<div class="msg user">${ this.escapeHtml(msg.content) }</div>`;
    }
    return `<div class="msg assistant md">${ this.renderMarkdown(msg.content) }</div>`;
  }

  renderMarkdown(raw) {
    const codeBlocks = [];
    const withPlaceholders = String(raw ?? '').replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre class="md-pre"><code>${ this.escapeHtml(code.replace(/\n$/, '')) }</code></pre>`);
      return `\u0000CODEBLOCK_${ idx }\u0000`;
    });

    const lines = withPlaceholders.split('\n');
    const chunks = [];
    let listType = null;
    const closeList = () => { if (listType) { chunks.push(`</${ listType }>`); listType = null; } };

    for (const line of lines) {
      const codeToken = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(line.trim());
      if (codeToken) { closeList(); chunks.push(codeBlocks[Number(codeToken[1])]); continue; }

      const heading = /^(#{1,3})\s+(.+)$/.exec(line);
      if (heading) {
        closeList();
        const lvl = Math.min(heading[1].length + 2, 5);
        chunks.push(`<h${ lvl } class="md-h">${ this.renderInline(heading[2]) }</h${ lvl }>`);
        continue;
      }

      const ul = /^\s*[-*•]\s+(.+)$/.exec(line);
      if (ul) {
        if (listType !== 'ul') { closeList(); chunks.push('<ul class="md-list">'); listType = 'ul'; }
        chunks.push(`<li>${ this.renderInline(ul[1]) }</li>`);
        continue;
      }

      const ol = /^\s*\d+\.\s+(.+)$/.exec(line);
      if (ol) {
        if (listType !== 'ol') { closeList(); chunks.push('<ol class="md-list">'); listType = 'ol'; }
        chunks.push(`<li>${ this.renderInline(ol[1]) }</li>`);
        continue;
      }

      closeList();
      if (!line.trim()) { chunks.push('<div class="md-gap"></div>'); continue; }
      chunks.push(`<p class="md-p">${ this.renderInline(line) }</p>`);
    }
    closeList();
    return chunks.join('');
  }

  renderInline(text) {
    const inlineCodes = [];
    const safe = this.escapeHtml(text).replace(/`([^`]+)`/g, (_m, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code class="md-code">${ code }</code>`);
      return `\u0000IC_${ idx }\u0000`;
    });
    const formatted = safe
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
    return formatted.replace(/\u0000IC_(\d+)\u0000/g, (_m, idx) => inlineCodes[Number(idx)] || '');
  }

  renderDetailControl(detailLevel, compact = false) {
    const options = [
      ['brief', 'Brief'],
      ['standard', 'Standard'],
      ['detailed', 'Detailed'],
    ];
    return `
      <div class="detail-seg ${ compact ? 'compact' : '' }" role="group" aria-label="Thread detail level">
        ${ options.map(([val, label]) => `
          <button type="button" class="detail-seg-btn ${ detailLevel === val ? 'active' : '' }"
            data-action="set-detail-level" data-level="${ val }">${ label }</button>
        `).join('') }
      </div>
    `;
  }

  resolveActivityBarText(detailLevel, rawActivity, activeState, activeStateLabel, running) {
    if (detailLevel === 'detailed') {
      if (rawActivity) return rawActivity;
      if (running || activeState === 'working') return activeStateLabel || 'Working…';
      return '';
    }
    if (running || activeState === 'working') return 'Sulla is working…';
    return '';
  }
}
