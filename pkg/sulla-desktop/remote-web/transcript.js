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
    this.standardKinds = new Set(['user', 'sulla', 'streaming', 'html', 'proactive', 'assistant', 'error', 'notice', 'tool_question', 'tool_approval']);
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
    const tail = list.slice(-6).map(m => `${ m?.id || '' }:${ m?.status || '' }:${ String(m?.content || '').length }`).join(',');
    return `${ list.length }|${ list[0]?.id || '' }|${ tail }|${ running ? 1 : 0 }|${ String(streaming || '').length }`;
  }

  filterMessages(messages, detailLevel) {
    const nonEmpty = (messages || [])
      .map(m => (m ? { ...m, content: this.cleanContent(m.content) } : null))
      .filter(m => m && (m.content.length > 0 || m.kind === 'tool_question' || m.kind === 'tool_approval'));
    if (detailLevel === 'detailed') {
      return nonEmpty.filter(m => this.standardKinds.has(m.kind) || this.traceKinds.has(m.kind) || m.role === 'user' || m.role === 'assistant');
    }

    const standard = nonEmpty.filter((m) => {
      if (this.traceKinds.has(m.kind) || m.role === 'tool') return false;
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
      if (msg.kind === 'user' || msg.role === 'user' || msg.kind === 'error' || msg.kind === 'tool_question' || msg.kind === 'tool_approval') {
        flushTurn();
        out.push(msg);
      } else if (msg.kind === 'proactive') {
        continue;
      } else if (msg.role === 'assistant' || msg.kind === 'sulla' || msg.kind === 'html') {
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

  renderProactiveCard(msg) {
    const raw = String(msg?.content ?? '').trim();
    const match = /^([^:\n]{1,80}):\s*([\s\S]+)$/.exec(raw);
    const title = match ? match[1].trim() : 'Background agent report';
    const body = match ? match[2].trim() : raw;
    return `
      <details class="msg proactive-card" data-kind="proactive">
        <summary class="proactive-summary">
          <span class="proactive-dot" aria-hidden="true"></span>
          <span class="proactive-title">${ this.escapeHtml(title) }</span>
          <span class="proactive-meta">Agent report</span>
          <span class="proactive-chev" aria-hidden="true">▸</span>
        </summary>
        <div class="proactive-body md">${ this.renderMarkdown(body) }</div>
      </details>
    `.trim();
  }

  replyExcerpt(text, max = 600) {
    const clean = String(text ?? '').replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean).join('\n');
    if (clean.length <= max) return clean;
    const cut = clean.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return `${ (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() }…`;
  }

  composeReply(excerpt, body) {
    const quote = String(excerpt ?? '').split('\n').map(line => `> ${ line }`).join('\n');
    const trimmed = String(body ?? '').trim();
    return trimmed ? `${ quote }\n\n${ trimmed }` : quote;
  }

  parseReply(text) {
    const lines = String(text ?? '').split('\n');
    let end = 0;
    while (end < lines.length && /^> ?/.test(lines[end])) end++;
    if (end === 0) return null;
    const quote = lines.slice(0, end).map(line => line.replace(/^> ?/, '')).join('\n').trim();
    const body = lines.slice(end).join('\n').trim();
    return quote ? { quote, body } : null;
  }

  formatMessageTimestamp(ts) {
    const ms = Number(ts || 0);
    if (!Number.isFinite(ms) || ms <= 0) return 'Just now';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return 'Just now';
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  renderMessageMetaTray(msg, align) {
    const msgKey = String(msg?.id || '');
    return `
      <div class="msg-meta-tray ${ align }" data-msg-meta-for="${ this.escapeHtml(msgKey) }">
        <span class="msg-meta-time">${ this.escapeHtml(this.formatMessageTimestamp(msg?.createdAt)) }</span>
        <button type="button" class="msg-copy-btn" data-action="reply-msg" data-msg-id="${ this.escapeHtml(msgKey) }" aria-label="Reply to message">Reply</button>
        <button type="button" class="msg-copy-btn" data-action="copy-msg" data-msg-id="${ this.escapeHtml(msgKey) }" aria-label="Copy message">Copy</button>
      </div>
    `.trim();
  }

  renderMessage(msg, detailLevel, expandedMessageId = null) {
    if (this.traceKinds.has(msg.kind) || msg.role === 'tool') {
      if (detailLevel !== 'detailed') return '';
      const tag = this.traceLabels[msg.kind] || 'Activity';
      const firstLine = msg.content.trim().split('\n')[0].slice(0, 180);
      return `<div class="trace-row"><span class="trace-tag">${ this.escapeHtml(tag) }</span><span class="trace-text">${ this.escapeHtml(firstLine) }</span></div>`;
    }
    if (msg.kind === 'proactive') {
      return this.renderProactiveCard(msg);
    }
    const msgKey = String(msg.id || '');
    const toggleAttr = msgKey ? ` data-msg-toggle="${ this.escapeHtml(msgKey) }"` : '';
    let align = 'assistant';
    let bubbleHtml = '';
    if (msg.kind === 'error') {
      bubbleHtml = `<div class="msg error"${ toggleAttr }>${ this.escapeHtml(msg.content) }</div>`;
    } else if (msg.kind === 'notice') {
      bubbleHtml = `<div class="msg system"${ toggleAttr }>${ this.escapeHtml(msg.content) }</div>`;
    } else if (msg.role === 'user' || msg.kind === 'user') {
      align = 'user';
      const parsed = this.parseReply(msg.content);
      bubbleHtml = parsed
        ? `<div class="msg user"${ toggleAttr }><div class="msg-reply-quote">${ this.escapeHtml(parsed.quote) }</div>${ parsed.body ? `<div class="msg-reply-body">${ this.escapeHtml(parsed.body) }</div>` : '' }</div>`
        : `<div class="msg user"${ toggleAttr }>${ this.escapeHtml(msg.content) }</div>`;
    } else {
      bubbleHtml = `<div class="msg assistant md"${ toggleAttr }>${ this.renderMarkdown(msg.content) }</div>`;
    }
    if (msgKey && expandedMessageId === msgKey) {
      return `${ bubbleHtml }${ this.renderMessageMetaTray(msg, align) }`;
    }
    return bubbleHtml;
  }

  renderMarkdown(raw) {
    const codeBlocks = [];
    const withPlaceholders = String(raw ?? '').replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      const langLabel = lang ? this.escapeHtml(lang.toUpperCase()) : 'CODE';
      const trimmed = code.replace(/\n$/, '');
      const lineCount = trimmed ? trimmed.split('\n').length : 0;
      if (lineCount > 8) {
        codeBlocks.push(`
          <details class="md-pre-wrap md-pre-fold">
            <summary class="md-pre-bar">
              <span class="md-pre-lang">${ langLabel } · ${ lineCount } lines · Show</span>
              <button type="button" class="md-copy-btn" data-action="copy-code" aria-label="Copy code">Copy</button>
            </summary>
            <pre class="md-pre"><code>${ this.escapeHtml(trimmed) }</code></pre>
          </details>
        `.trim());
      } else {
        codeBlocks.push(`
          <div class="md-pre-wrap">
            <div class="md-pre-bar">
              <span class="md-pre-lang">${ langLabel }</span>
              <button type="button" class="md-copy-btn" data-action="copy-code" aria-label="Copy code">Copy</button>
            </div>
            <pre class="md-pre"><code>${ this.escapeHtml(trimmed) }</code></pre>
          </div>
        `.trim());
      }
      return `\u0000CODEBLOCK_${ idx }\u0000`;
    });

    const lines = withPlaceholders.split('\n');
    const chunks = [];
    let listType = null;
    const closeList = () => { if (listType) { chunks.push(`</${ listType }>`); listType = null; } };
    const tableSepRe = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
    const splitTableRow = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const codeToken = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(line.trim());
      if (codeToken) { closeList(); chunks.push(codeBlocks[Number(codeToken[1])]); continue; }

      if (line.includes('|') && i + 1 < lines.length && tableSepRe.test(lines[i + 1])) {
        closeList();
        const headers = splitTableRow(line);
        const bodyRows = [];
        let j = i + 2;
        while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
          bodyRows.push(splitTableRow(lines[j]));
          j++;
        }
        const hasLongCell = bodyRows.some(r => r.some(c => String(c || '').length > 60));
        const stacked = headers.length >= 4 || hasLongCell;
        const headerLabels = headers.map(h => String(h || '').replace(/[*_`]/g, '').trim());
        const thead = `<thead><tr>${ headers.map(h => `<th>${ this.renderInline(h) }</th>`).join('') }</tr></thead>`;
        const tbody = bodyRows.length
          ? `<tbody>${ bodyRows.map(r => `<tr>${ headers.map((_, ci) => {
            const rawCell = r[ci] ?? '';
            const label = headerLabels[ci] || '';
            const cls = rawCell.length > 60 ? ' class="md-cell-long"' : '';
            const dataAttr = label ? ` data-label="${ this.escapeHtml(label) }"` : '';
            const cellBody = rawCell.trim() ? `<span class="md-cell-val">${ this.renderInline(rawCell) }</span>` : '';
            return `<td${ cls }${ dataAttr }>${ cellBody }</td>`;
          }).join('') }</tr>`).join('') }</tbody>`
          : '';
        chunks.push(`<div class="md-table-wrap${ stacked ? ' md-table-wrap-stacked' : '' }"><table class="md-table${ stacked ? ' md-table-stacked' : '' }">${ thead }${ tbody }</table></div>`);
        i = j - 1;
        continue;
      }

      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
        closeList();
        chunks.push('<hr class="md-hr" />');
        continue;
      }

      const heading = /^(#{1,4})\s+(.+)$/.exec(line);
      if (heading) {
        closeList();
        const lvl = Math.min(heading[1].length + 2, 6);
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
    const links = [];
    const withCodes = String(text ?? '').replace(/`([^`]+)`/g, (_m, code) => {
      const idx = inlineCodes.length;
      inlineCodes.push(`<code class="md-code">${ this.escapeHtml(code) }</code>`);
      return `\u0000IC_${ idx }\u0000`;
    });
    const withLinks = withCodes.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, rawLabel, rawUrl) => {
      const idx = links.length;
      const url = String(rawUrl || '').trim();
      const labelHtml = this.escapeHtml(rawLabel).replace(/\u0000IC_(\d+)\u0000/g, (_c, ci) => inlineCodes[Number(ci)] || '');
      let html = labelHtml;
      if (/^https?:\/\//i.test(url)) {
        html = `<a class="md-link" href="${ this.escapeHtml(url) }" target="_blank" rel="noopener noreferrer">${ labelHtml }</a>`;
      } else if (/^file:\/\//i.test(url)) {
        const plainTitle = String(rawLabel || '').replace(/\u0000IC_\d+\u0000/g, '').trim() || 'File';
        html = `<span class="md-file-ref" title="${ this.escapeHtml(plainTitle) }">${ labelHtml }</span>`;
      }
      links.push(html);
      return `\u0000LN_${ idx }\u0000`;
    });
    const withBareUrls = withLinks.replace(/https?:\/\/[^\s<>"'\u0000]+/gi, (match) => {
      let url = match;
      let trailing = '';
      while (/[.,;:!?)]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      if (!url) return match;
      const idx = links.length;
      const safeUrl = this.escapeHtml(url);
      links.push(`<a class="md-link" href="${ safeUrl }" target="_blank" rel="noopener noreferrer">${ safeUrl }</a>`);
      return `\u0000LN_${ idx }\u0000${ trailing }`;
    });
    const safe = this.escapeHtml(withBareUrls)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
    return safe
      .replace(/\u0000LN_(\d+)\u0000/g, (_m, idx) => links[Number(idx)] || '')
      .replace(/\u0000IC_(\d+)\u0000/g, (_m, idx) => inlineCodes[Number(idx)] || '');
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
      return activeState !== 'idle' ? (activeStateLabel || '') : '';
    }
    if (running || activeState === 'working') return activeStateLabel || 'Sulla is working…';
    if (activeState && activeState !== 'idle') return activeStateLabel || '';
    return '';
  }

  resolveStatusStrip({
    detailLevel = 'standard',
    rawActivity = '',
    activeState = 'idle',
    activeStateLabel = '',
    statusDetail = '',
    statusReport = '',
    running = false,
    msgCount = 0,
  } = {}) {
    const primary = this.resolveActivityBarText(detailLevel, rawActivity, activeState, activeStateLabel, running);
    const report = String(statusReport || '').replace(/\s+/g, ' ').trim();
    const fallbackDetail = String(statusDetail || '').replace(/\s+/g, ' ').trim();
    const detail = report || (detailLevel === 'detailed' && rawActivity && rawActivity !== primary ? rawActivity : fallbackDetail);
    const label = primary || (detail ? 'Status' : '');
    const viewName = detailLevel === 'brief' ? 'Brief' : detailLevel === 'detailed' ? 'Detailed' : 'Standard';
    const meta = msgCount > 0 ? `${ viewName } · ${ msgCount }` : viewName;
    const tone = running || activeState === 'working' ? 'working' : (activeState || 'idle');
    return {
      visible: Boolean(label || detail),
      label,
      detail:  detail && detail !== label ? detail : '',
      meta,
      tone,
    };
  }
}
