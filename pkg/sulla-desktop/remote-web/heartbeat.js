// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const DEFAULT_MSG =
  'Heartbeat: give me a short update on what moved since your last update, then keep working on anything unfinished. If nothing is in flight, reply in one line.';

/**
 * Full per-chat heartbeat control for the mobile PWA: composer pill with live
 * countdown, unified-dropdown summary row, and bottom-sheet editor backed by
 * Sulla Desktop's ChatHeartbeatAuthority.
 */
export class HeartbeatSheetController {
  constructor(api, state, onRender) {
    this.api = api;
    this.state = state;
    this.onRender = onRender;
    this.presets = [5, 15, 30, 60];
    this.expiries = [
      { id: 'none', label: 'Until off', hours: null },
      { id: '1h',   label: '1h',        hours: 1 },
      { id: '4h',   label: '4h',        hours: 4 },
      { id: '8h',   label: '8h',        hours: 8 },
    ];
    this.tickTimer = null;
  }

  startTicker() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.patchCountdowns(), 1000);
  }

  escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  getActiveStatus() {
    const tid = this.state.selectedThreadId;
    return tid ? (this.state.heartbeatByThread.get(tid) || null) : null;
  }

  async refresh(threadId, silent = true) {
    if (!threadId) return null;
    try {
      const res = await this.api.getHeartbeat(threadId);
      if (res?.heartbeat) {
        this.state.heartbeatByThread.set(threadId, res.heartbeat);
        if (res.heartbeat.threadId) this.state.heartbeatByThread.set(res.heartbeat.threadId, res.heartbeat);
        if (!silent || threadId === this.state.selectedThreadId) this.patchCountdowns();
        if (!silent) this.onRender();
        return res.heartbeat;
      }
    } catch { /* ignore when offline */ }
    return null;
  }

  async openSheet() {
    const tid = this.state.selectedThreadId;
    if (!tid) return;
    this.state.tabPickerOpen = false;
    this.state.hbSheetOpen = true;
    this.state.hbError = null;
    this.state.hbSaving = false;
    const cached = this.getActiveStatus();
    this.seedDraft(cached);
    this.onRender();
    const fresh = await this.refresh(tid, true);
    if (fresh && this.state.hbSheetOpen) {
      this.seedDraft(fresh);
      this.onRender();
    }
  }

  closeSheet() {
    this.state.hbSheetOpen = false;
    this.state.hbError = null;
    this.onRender();
  }

  seedDraft(hb) {
    const enabled = Boolean(hb?.enabled && !hb?.paused);
    const mins = hb?.intervalMinutes || 15;
    const isPreset = this.presets.includes(mins);
    this.state.hbDraft = {
      enabled,
      preset:         isPreset ? String(mins) : 'custom',
      customMinutes:  String(mins),
      expiry:         hb?.expiresAt ? 'keep' : 'none',
      existingExpiry: hb?.expiresAt || null,
      message:        hb?.message || hb?.defaultMessage || DEFAULT_MSG,
      defaultMessage: hb?.defaultMessage || DEFAULT_MSG,
    };
  }

  async handleAction(action, data) {
    const d = this.state.hbDraft;
    if (action === 'hb-open') return this.openSheet();
    if (action === 'hb-close') return this.closeSheet();
    if (!d) return;
    if (action === 'hb-toggle') { d.enabled = !d.enabled; this.onRender(); return; }
    if (action === 'hb-preset') {
      d.preset = data.preset || '15';
      if (d.preset !== 'custom') d.customMinutes = d.preset;
      d.enabled = true;
      this.onRender();
      return;
    }
    if (action === 'hb-expiry') { d.expiry = data.expiry || 'none'; this.onRender(); return; }
    if (action === 'hb-reset-msg') {
      d.message = d.defaultMessage || DEFAULT_MSG;
      this.onRender();
      return;
    }
    if (action === 'hb-turn-off') {
      d.enabled = false;
      return this.saveSheet();
    }
    if (action === 'hb-save') return this.saveSheet();
    if (action === 'hb-wake-now') return this.wakeNow();
  }

  handleInput(field, value) {
    if (!this.state.hbDraft) return;
    if (field === 'custom') this.state.hbDraft.customMinutes = value;
    if (field === 'message') this.state.hbDraft.message = value;
  }

  async saveSheet() {
    const tid = this.state.selectedThreadId;
    const d = this.state.hbDraft;
    if (!tid || !d) return;
    let intervalMinutes = null;
    if (d.enabled) {
      const parsed = Number(d.preset === 'custom' ? d.customMinutes : d.preset);
      if (!Number.isFinite(parsed) || parsed < 0.1 || parsed > 1440) {
        this.state.hbError = 'Enter an interval between 0.1 and 1440 minutes.';
        this.onRender();
        return;
      }
      intervalMinutes = parsed;
    }

    let expiresAt = null;
    if (d.enabled) {
      if (d.expiry === 'keep') expiresAt = d.existingExpiry || null;
      else {
        const exp = this.expiries.find(e => e.id === d.expiry);
        expiresAt = exp?.hours ? Date.now() + exp.hours * 3_600_000 : null;
      }
    }

    this.state.hbSaving = true;
    this.state.hbError = null;
    this.onRender();
    try {
      const res = await this.api.setHeartbeat(tid, {
        intervalMinutes,
        message:   (d.message || '').trim() || d.defaultMessage || DEFAULT_MSG,
        expiresAt,
      });
      if (res?.heartbeat) {
        this.state.heartbeatByThread.set(tid, res.heartbeat);
        if (res.heartbeat.threadId) this.state.heartbeatByThread.set(res.heartbeat.threadId, res.heartbeat);
      }
      this.state.hbSheetOpen = false;
    } catch (error) {
      this.state.hbError = error.message;
    } finally {
      this.state.hbSaving = false;
      this.onRender();
    }
  }

  async wakeNow() {
    const tid = this.state.selectedThreadId;
    const d = this.state.hbDraft;
    if (!tid || !d) return;
    const msg = (d.message || '').trim() || d.defaultMessage || DEFAULT_MSG;
    this.state.hbSaving = true;
    this.state.hbError = null;
    this.onRender();
    try {
      await this.api.sendMessage(tid, msg, this.state.config?.defaultAgentId, this.state.runningThreads.has(tid));
      this.state.hbSheetOpen = false;
    } catch (error) {
      this.state.hbError = error.message;
    } finally {
      this.state.hbSaving = false;
      this.onRender();
    }
  }

  formatCountdown(nextAt, short = false) {
    if (!nextAt) return '';
    const diffSec = Math.max(0, Math.round((nextAt - Date.now()) / 1000));
    if (diffSec < 60) return short ? `${ diffSec }s` : `${ diffSec }s`;
    const mins = Math.floor(diffSec / 60);
    const secs = diffSec % 60;
    if (mins >= 60) {
      const hrs = Math.floor(mins / 60);
      const rem = mins % 60;
      return short ? `${ hrs }h${ rem ? `${ rem }m` : '' }` : `${ hrs }h ${ rem }m`;
    }
    return short ? `${ mins }m` : `${ mins }m ${ secs }s`;
  }

  patchCountdowns() {
    const hb = this.getActiveStatus();
    const armed = Boolean(hb?.enabled && !hb?.paused);
    const pill = document.getElementById('hb-composer-btn');
    if (pill) {
      pill.classList.toggle('armed', armed);
      const txt = armed ? (this.formatCountdown(hb.nextAt, true) || `${ hb.intervalMinutes }m`) : '';
      const span = pill.querySelector('.hb-pill-time');
      if (span) span.textContent = txt;
    }
    const sub = document.getElementById('hb-sheet-sub');
    if (sub && hb) sub.textContent = this.sheetSubtitle(hb);
  }

  sheetSubtitle(hb) {
    if (!hb?.enabled) return 'Off · Tap ON to schedule periodic check-ins';
    const next = hb.nextAt ? `Next wake in ${ this.formatCountdown(hb.nextAt, false) }` : `Every ${ hb.intervalMinutes }m`;
    const who = hb.actor ? ` · Set by ${ hb.actor }` : '';
    const exp = hb.expiresAt ? ` · Ends in ${ this.formatCountdown(hb.expiresAt, true) }` : '';
    return `${ next }${ who }${ exp }`;
  }

  renderComposerButton(state) {
    if (!state.selectedThreadId) return '';
    const hb = this.getActiveStatus();
    const armed = Boolean(hb?.enabled && !hb?.paused);
    const shortTime = armed ? (this.formatCountdown(hb.nextAt, true) || `${ hb.intervalMinutes }m`) : '';
    return `
      <button id="hb-composer-btn" type="button" class="hb-composer-btn ${ armed ? 'armed' : '' }" data-action="hb-open"
        title="${ armed ? `Heartbeat armed (${ hb.intervalMinutes }m)` : 'Configure chat heartbeat' }"
        aria-label="Chat heartbeat">
        <span class="hb-heart">♥</span><span class="hb-pill-time">${ this.escapeHtml(shortTime) }</span>
      </button>
    `;
  }

  renderDropdownRow(state) {
    const hb = this.getActiveStatus();
    const armed = Boolean(hb?.enabled && !hb?.paused);
    const summary = armed
      ? `Every ${ hb.intervalMinutes }m${ hb.nextAt ? ` · ${ this.formatCountdown(hb.nextAt, true) }` : '' }`
      : 'Off';
    return `
      <div class="tab-popover-row">
        <span class="tab-popover-label">Heartbeat</span>
        <span class="hb-drop-summary ${ armed ? 'armed' : '' }">${ this.escapeHtml(summary) }</span>
        <button type="button" class="mini-btn" style="margin-left:auto;" data-action="hb-open">${ armed ? 'Edit' : 'Configure' }</button>
      </div>
    `;
  }

  renderSheet(state) {
    if (!state.hbSheetOpen || !state.hbDraft) return '';
    const hb = this.getActiveStatus();
    const d = state.hbDraft;
    const busy = Boolean(state.hbSaving);
    return `
      <div class="hb-sheet-backdrop" data-action="hb-close"></div>
      <section class="hb-sheet" role="dialog" aria-label="Chat Heartbeat">
        <div class="hb-sheet-head">
          <div>
            <div class="hb-sheet-title"><span class="hb-heart ${ d.enabled ? 'on' : '' }">♥</span> Chat Heartbeat</div>
            <div id="hb-sheet-sub" class="hb-sheet-sub">${ this.escapeHtml(this.sheetSubtitle(hb)) }</div>
          </div>
          <button type="button" role="switch" aria-checked="${ d.enabled ? 'true' : 'false' }"
            class="hb-switch ${ d.enabled ? 'on' : '' }" data-action="hb-toggle">
            <span>${ d.enabled ? 'ON' : 'OFF' }</span>
          </button>
        </div>

        <div class="hb-section">
          <div class="hb-label">Wake every</div>
          <div class="hb-pills">
            ${ this.presets.map(m => `<button type="button" class="hb-pill ${ d.preset === String(m) ? 'active' : '' }" data-action="hb-preset" data-preset="${ m }">${ m }m</button>`).join('') }
            <button type="button" class="hb-pill ${ d.preset === 'custom' ? 'active' : '' }" data-action="hb-preset" data-preset="custom">Custom</button>
          </div>
          ${ d.preset === 'custom' ? `
            <input class="hb-input" type="number" min="0.1" max="1440" step="0.5" data-hb-input="custom"
              value="${ this.escapeHtml(d.customMinutes) }" placeholder="Minutes (1–1440)" />
          ` : '' }
        </div>

        <div class="hb-section">
          <div class="hb-label">Auto-stop</div>
          <div class="hb-pills">
            ${ this.expiries.map(e => `<button type="button" class="hb-pill ${ d.expiry === e.id ? 'active' : '' }" data-action="hb-expiry" data-expiry="${ e.id }">${ e.label }</button>`).join('') }
            ${ d.existingExpiry ? `<button type="button" class="hb-pill ${ d.expiry === 'keep' ? 'active' : '' }" data-action="hb-expiry" data-expiry="keep">Keep current</button>` : '' }
          </div>
        </div>

        <div class="hb-section">
          <div class="hb-label-row">
            <span class="hb-label">Heartbeat prompt</span>
            <button type="button" class="hb-link-btn" data-action="hb-reset-msg">Reset default</button>
          </div>
          <textarea class="hb-textarea" rows="4" data-hb-input="message">${ this.escapeHtml(d.message) }</textarea>
        </div>

        ${ state.hbError ? `<div class="error-banner">${ this.escapeHtml(state.hbError) }</div>` : '' }

        <div class="hb-actions">
          ${ hb?.enabled ? `<button type="button" class="btn danger" data-action="hb-turn-off" ${ busy ? 'disabled' : '' }>Turn Off</button>` : '' }
          <button type="button" class="btn" data-action="hb-wake-now" ${ busy ? 'disabled' : '' }>Wake Now</button>
          <span style="flex:1;"></span>
          <button type="button" class="btn" data-action="hb-close" ${ busy ? 'disabled' : '' }>Cancel</button>
          <button type="button" class="btn primary" data-action="hb-save" ${ busy ? 'disabled' : '' }>${ busy ? 'Saving…' : 'Save' }</button>
        </div>
      </section>
    `;
  }
}
