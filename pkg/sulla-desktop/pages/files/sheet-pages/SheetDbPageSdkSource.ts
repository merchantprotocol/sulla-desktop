// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The only script served by sulla-sheet://; it exposes data operations, never Files APIs. */
export class SheetDbPageSdkSource {
  source():string {
    return `(() => {
  const pending = new Map();
  const subscribers = new Map();
  let bridgeToken = '';
  let serial = 0;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const nextId = () => (globalThis.crypto && typeof crypto.randomUUID === 'function') ? crypto.randomUUID() : 'sheet-' + Date.now() + '-' + (++serial);
  const reply = (requestId, ok, value) => {
    const call = pending.get(requestId);
    if (!call) return;
    pending.delete(requestId);
    if (ok) call.resolve(value);
    else call.reject(new Error(typeof value === 'string' ? value : 'Sheet page request failed'));
  };
  addEventListener('message', event => {
    if (event.source !== parent || !event.data || typeof event.data !== 'object') return;
    const message = event.data;
    if (message.type === 'sulla-sheet:ready') {
      if (typeof message.requestId !== 'string') return;
      if (message.error || typeof message.bridgeToken !== 'string') {
        rejectReady(new Error(message.error || 'Sheet bridge unavailable'));
        return;
      }
      bridgeToken = message.bridgeToken;
      resolveReady(bridgeToken);
      return;
    }
    if (message.type === 'sulla-sheet:response' && typeof message.requestId === 'string') {
      reply(message.requestId, message.ok === true, message.ok === true ? message.result : message.error);
      return;
    }
    if (message.type === 'sulla-sheet:changed' && typeof message.subscriptionId === 'string') {
      const listener = subscribers.get(message.subscriptionId);
      if (listener) listener(message.rows || [], message.error);
    }
  });
  const call = async (operation, payload = {}) => {
    await ready;
    const requestId = nextId();
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      parent.postMessage({ type: 'sulla-sheet:request', requestId, bridgeToken, operation, payload }, '*');
    });
  };
  const sdk = {
    rows: options => call('rows', options || {}),
    row: rowId => call('row', { rowId }),
    subscribe: callback => {
      if (typeof callback !== 'function') throw new TypeError('subscribe requires a callback');
      let subscriptionId = '';
      let active = true;
      void call('subscribe', {}).then(result => {
        if (!active) {
          if (result && result.subscriptionId) void call('unsubscribe', { subscriptionId: result.subscriptionId }).catch(() => undefined);
          return;
        }
        subscriptionId = result.subscriptionId;
        subscribers.set(subscriptionId, callback);
        callback(result.rows || []);
      }).catch(error => { if (active) callback([], error); });
      return () => {
        active = false;
        if (!subscriptionId) return;
        subscribers.delete(subscriptionId);
        void call('unsubscribe', { subscriptionId }).catch(() => undefined);
      };
    },
    addRow: values => call('addRow', { requestId: nextId(), values }),
    updateRow: (rowId, values) => call('updateRow', { rowId, values }),
  };
  Object.defineProperty(window, 'sullaSheet', { value: Object.freeze(sdk), configurable: false, writable: false });
  parent.postMessage({ type: 'sulla-sheet:hello', requestId: nextId() }, '*');
})();`;
  }
}
