// SPDX-License-Identifier: GPL-2.0-or-later
// Drives checkin-funnel.html like a user: fills each stage's fields with realistic
// answers, clicks Next, and talks to the (scripted) coach until the session commits.
export class FunnelWalker {
  constructor(harness) {
    this.harness = harness;
    this.trace = [];
  }

  stageNumber() {
    const pos = this.harness.text('#cf-stage-pos');
    const m = /(\d+)\s*\/\s*(\d+)/.exec(pos);

    return m ? Number(m[1]) : NaN;
  }

  answerFor(el) {
    const hint = `${ el.getAttribute('placeholder') || '' } ${ el.getAttribute('aria-label') || '' } ${ el.closest('[data-field]')?.getAttribute('data-field') || '' }`.toLowerCase();

    if (/premortem|if .*then/.test(hint)) return 'If I start reorganizing tabs, then I will do 5 minutes of Step 1';
    if (/trigger|when/.test(hint)) return 'When I sit down at 9:00 AM';
    if (/done|proof|check/.test(hint)) return 'Outline has 200 words by 5 PM';
    if (/avoid/.test(hint)) return 'Checking the sample inbox before noon';

    return 'Write the first section of the sample project outline';
  }

  fillTextControls() {
    const host = this.harness.$('#cf-stage-host');
    const win = this.harness.window;
    let filled = 0;

    for (const el of host.querySelectorAll('textarea, input')) {
      const type = (el.getAttribute('type') || 'text').toLowerCase();

      if (el instanceof win.HTMLInputElement && !['text', 'search', ''].includes(type)) continue;
      if (el.disabled || el.readOnly || String(el.value || '').trim()) continue;
      this.harness.type(el, this.answerFor(el));
      filled += 1;
    }
    for (const sel of host.querySelectorAll('select')) {
      if (sel.value) continue;
      const opt = [...sel.options].find(o => o.value);

      if (opt) { this.harness.type(sel, opt.value); filled += 1; }
    }

    return filled;
  }

  /** For fields still flagged invalid (chips, checkboxes, radio-like buttons), pick the first option. */
  pickChoicesInInvalidFields() {
    const host = this.harness.$('#cf-stage-host');
    let picked = 0;

    for (const field of host.querySelectorAll('[data-field][data-invalid="true"], [data-field]')) {
      const invalid = field.getAttribute('data-invalid') === 'true';
      const choice = field.querySelector('input[type="checkbox"]:not(:checked), input[type="radio"]:not(:checked), button[aria-pressed="false"], [role="checkbox"][aria-checked="false"], [role="radio"][aria-checked="false"]');

      if (!invalid || !choice) continue;
      this.harness.click(choice);
      picked += 1;
    }

    return picked;
  }

  /** @returns {Promise<'advanced'|'sent-to-coach'>} */
  async advanceStage() {
    const before = this.stageNumber();
    const sendsBefore = this.harness.bridge.chatSends.length;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      this.fillTextControls();
      this.harness.click('#cf-next');
      await this.harness.settle(120);
      if (this.stageNumber() > before) {
        this.trace.push(`stage ${ before } -> ${ this.stageNumber() }`);

        return 'advanced';
      }
      if (this.harness.bridge.chatSends.length > sendsBefore) {
        this.trace.push(`stage ${ before } -> sent to coach`);

        return 'sent-to-coach';
      }
      if (this.pickChoicesInInvalidFields() === 0 && attempt > 0) break;
      await this.harness.settle(60);
    }
    const invalid = this.harness.$$('#cf-stage-host [data-invalid="true"]').map(f => f.getAttribute('data-field'));

    throw new Error(`Stuck on stage ${ before }; invalid fields: ${ invalid.join(', ') || '(none flagged)' }; stage text: ${ this.harness.text('#cf-stage-host').slice(0, 300) }`);
  }

  async sendChat(text) {
    const input = this.harness.$('#cf-input');

    await this.harness.waitFor(() => !this.harness.$('#cf-send').disabled, { label: 'send enabled', timeoutMs: 6000 });
    this.harness.type(input, text);
    this.harness.click('#cf-send');
    await this.harness.settle(80);
  }

  async waitForCoachTurns(count) {
    await this.harness.waitFor(() => this.harness.bridge.chatSends.length >= count, { label: `${ count } chat sends`, timeoutMs: 6000 });
    // replies land via chat-event; allow the 'done' grace timer (2.5s after 'message') to unlock Send
    await this.harness.settle(200);
  }

  /** Walks stages 1..N until the stage counter reaches `lastStage`. */
  async walkTo(lastStage) {
    while (this.stageNumber() < lastStage) await this.advanceStage();
  }
}
