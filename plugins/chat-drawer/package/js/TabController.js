// SPDX-License-Identifier: GPL-2.0-or-later
// Base class for one drawer tab. Loads a snapshot with the tab's list method, keeps it
// live from the matching topic, and tracks what the user should see when the host
// refuses (permission_denied), revokes (bridge.revoked) or can't serve (unavailable).
// Subclasses only normalize data and draw the ready state.

/** @typedef {'loading'|'ready'|'denied'|'revoked'|'unavailable'|'error'} TabState */

export class TabController {
  /**
   * @param options.id          tab id ('sulla', 'results', ...)
   * @param options.label       tab label
   * @param options.topic       bridge topic, e.g. 'chat.agents'
   * @param options.what        plain words for messages, e.g. "the agents"
   * @param options.collection  the SDK collection (client.chat.agents ...): watch()
   * @param options.revocations (listener) => unsubscribe; the SDK's client.onRevoked
   * @param options.dom         DomBuilder
   * @param options.nav         NavigationService
   * @param options.time        TimeText
   */
  constructor({ id, label, topic, what, collection, revocations, dom, nav, time }) {
    this.id = id;
    this.label = label;
    this.topic = topic;
    this.what = what;
    this.collection = collection;
    this.revocations = revocations;
    this.dom = dom;
    this.nav = nav;
    this.time = time;
    /** @type {TabState} */
    this.state = 'loading';
    this.data = this.normalize(undefined);
    this.listeners = new Set();
    this.stopWatch = null;
    this.stopRevoked = null;
  }

  /** Called with no arguments whenever state or data changes. */
  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start() {
    this.stopRevoked ??= this.revocations(event => {
      if (event?.topic === this.topic) this.revoke();
    });
    this.watch();
  }

  /** Re-reads the snapshot (active chat changed, or the user pressed Retry). */
  reload() {
    this.stopWatch?.();
    this.stopWatch = null;
    if (this.state !== 'revoked') this.setState('loading');
    this.watch();
  }

  watch() {
    this.stopWatch = this.collection.watch(data => this.receive(data), error => this.fail(error));
  }

  receive(data) {
    this.data = this.normalize(data);
    this.setState('ready');
  }

  fail(error) {
    this.stopWatch = null;
    const code = error?.code;
    if (code === 'permission_denied') {
      // Once revoked, a later refusal is the same story: keep saying "removed".
      this.clearData(this.state === 'revoked' ? 'revoked' : 'denied');
    } else if (code === 'unavailable') this.clearData('unavailable');
    else this.setState('error');
  }

  revoke() {
    this.stopWatch?.();
    this.stopWatch = null;
    this.clearData('revoked');
  }

  clearData(state) {
    this.data = this.normalize(undefined);
    this.setState(state);
  }

  setState(state) {
    this.state = state;
    for (const listener of [...this.listeners]) listener();
  }

  dispose() {
    this.stopWatch?.();
    this.stopRevoked?.();
    this.stopWatch = null;
    this.stopRevoked = null;
    this.listeners.clear();
  }

  // ----- overridable -----

  /** Host data → this tab's model. Must accept undefined (no data yet). */
  normalize(data) { return Array.isArray(data) ? data : [] }

  /** Number of items, for the tab badge. */
  count() { return Array.isArray(this.data) ? this.data.length : 0 }

  /** { text, tone: 'you'|'n' } or null. */
  badge() { return this.count() ? { text: String(this.count()), tone: 'n' } : null }

  /** Whether the tab shows in the tab bar. */
  visible() { return true }

  /** Shows a live "working" dot instead of a badge. */
  pulse() { return false }

  emptyText() { return 'Nothing here yet.' }

  /** Draws the ready, non-empty state. Returns a node or an array of nodes. */
  renderItems() { return [] }

  // ----- rendering -----

  /** Fills `panel` for the current state. */
  render(panel) {
    panel.replaceChildren(...[this.renderState()].flat());
  }

  renderState() {
    const d = this.dom;
    switch (this.state) {
    case 'loading':
      return d.el('p', { className: 'cd-muted', role: 'status' }, 'Loading…');
    case 'revoked':
      return this.renderMessage('Permission removed', `This plugin can no longer read ${ this.what } in this chat. Turn it back on in Settings › Plugins.`, 'cd-perm');
    case 'denied':
      return this.renderMessage('Permission not granted', `This plugin isn't allowed to read ${ this.what }. You can grant it in Settings › Plugins.`, 'cd-perm');
    case 'unavailable':
      return this.renderMessage('Not available right now', `Sulla can't show ${ this.what } here at the moment.`, 'cd-unavailable', true);
    case 'error':
      return this.renderMessage(`Couldn't load ${ this.what }`, 'Something went wrong reading this chat.', 'cd-error', true);
    default:
      return this.count() ? this.renderItems() : d.el('p', { className: 'cd-empty' }, this.emptyText());
    }
  }

  renderMessage(title, body, className, retry = false) {
    const d = this.dom;
    return d.el('div', { className: `cd-state ${ className }`, role: 'status', dataset: { state: this.state } },
      d.el('b', {}, title),
      d.el('p', {}, body),
      retry ? d.el('button', { type: 'button', className: 'cd-btn', on: { click: () => this.reload() } }, 'Retry') : null,
    );
  }

  /** A "View in chat"-style button that jumps the core UI. */
  jumpButton(text, label, go) {
    return this.dom.el('button', { type: 'button', className: 'cd-jump', 'aria-label': label, on: { click: go } }, text);
  }
}
