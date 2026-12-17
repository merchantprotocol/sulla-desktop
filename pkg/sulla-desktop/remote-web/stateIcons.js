// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export class ThreadStateIcons {
  escapeAttr(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  tabIds(tab) {
    return [...new Set([tab?.backendThreadId, tab?.chatThreadId, tab?.tabId].filter(Boolean))];
  }

  hasVisibleDecision(tab, state) {
    const ids = this.tabIds(tab);
    if (!ids.length) return false;
    const dismissed = state.dismissedDecisionIds;
    return (state.decisions || []).some((d) => {
      if (dismissed && dismissed.has(d.id)) return false;
      return ids.includes(d.conversationId) || (d.displayConversationId && ids.includes(d.displayConversationId));
    });
  }

  resolveState(tab, state) {
    const ids = this.tabIds(tab);
    if (this.hasVisibleDecision(tab, state)) return 'needs_you';
    if (tab.running || ids.some(id => state.runningThreads?.has(id))) return 'working';
    if (tab.activityState && tab.activityState !== 'idle' && tab.activityState !== 'needs_you') {
      return tab.activityState;
    }
    return 'idle';
  }

  resolveLabel(tab, state, resolvedState) {
    const st = resolvedState || this.resolveState(tab, state);
    if (st === 'needs_you') {
      return (tab?.activityState === 'needs_you' && tab?.activityLabel) ? tab.activityLabel : this.defaultLabel('needs_you');
    }
    if (tab?.activityState === st && tab?.activityLabel) return tab.activityLabel;
    return this.defaultLabel(st);
  }

  optionPrefix(st) {
    switch (st) {
    case 'needs_you': return '❗ ';
    case 'stalled':   return '🔴 ';
    case 'working':   return '🔵 ';
    case 'waiting':   return '⏳ ';
    case 'quiet':     return '🟡 ';
    default:          return '○ ';
    }
  }

  defaultLabel(st) {
    switch (st) {
    case 'needs_you': return 'Needs your input';
    case 'stalled':   return 'Stalled';
    case 'working':   return 'Agent working';
    case 'waiting':   return 'Waiting (agent / heartbeat)';
    case 'quiet':     return 'Quiet';
    default:          return 'Inactive';
    }
  }

  renderIcon(st, title = '') {
    const safeTitle = this.escapeAttr(title || this.defaultLabel(st));
    let svg = '<circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" stroke-width="2"/>';
    if (st === 'working') {
      svg = '<path d="M12 3a9 9 0 1 1-9 9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>';
    } else if (st === 'waiting') {
      svg = '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
    } else if (st === 'needs_you') {
      svg = '<circle cx="12" cy="12" r="9" fill="currentColor" opacity="0.2"/><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="16" r="1.2" fill="currentColor"/>';
    } else if (st === 'stalled') {
      svg = '<path d="M12 3 21 19H3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 9v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="16" r="1" fill="currentColor"/>';
    } else if (st === 'quiet') {
      svg = '<circle cx="12" cy="12" r="6" fill="currentColor" opacity="0.45"/><circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" stroke-width="2"/>';
    }
    return `<span class="state-icon ${ this.escapeAttr(st) }" title="${ safeTitle }" aria-label="${ safeTitle }"><svg viewBox="0 0 24 24">${ svg }</svg></span>`;
  }

  renderLegendCard() {
    const items = [
      ['working', 'Working'],
      ['waiting', 'Waiting / Heartbeat'],
      ['needs_you', 'Needs you'],
      ['stalled', 'Stalled'],
      ['quiet', 'Quiet'],
      ['idle', 'Inactive'],
    ];
    return `
      <section class="card">
        <h3>Thread Status Icons</h3>
        <div class="legend-grid">
          ${ items.map(([st, label]) => `<div class="legend-item">${ this.renderIcon(st, label) }<span>${ label }</span></div>`).join('') }
        </div>
      </section>
    `;
  }
}
