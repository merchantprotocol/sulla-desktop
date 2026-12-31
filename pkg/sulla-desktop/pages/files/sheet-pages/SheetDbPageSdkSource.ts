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
  const nextId = () => (globalThis.crypto && typeof crypto.randomUUID === 'function') ? crypto.randomUUID() : 'sheet-' + Date.now() + '-' + (++serial);
  const helloRequestId = nextId();
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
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
      if (message.requestId !== helloRequestId) return;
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
  const display = value => {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'text' || value.type === 'url' || value.type === 'contact' || value.type === 'person') return value.text || '';
    if (value.type === 'status') return value.label || '';
    if (value.type === 'number' || value.type === 'currency') return String(value.value);
    if (value.type === 'date') return value.iso || '';
    if (value.type === 'checkbox') return value.checked ? '✓' : '';
    if (value.type === 'link') return (value.labels || []).join(', ');
    if (value.type === 'files') return (value.paths || []).join(', ');
    if (value.type === 'rollup') return value.value == null ? '' : String(value.value);
    return '';
  };
  const table = document.querySelector('main[data-sulla-sheet-id] table');
  if (table) {
    const body = table.querySelector('tbody');
    const headers = Array.from(table.querySelectorAll('thead th'));
    if (body) {
      const render = rows => {
        body.replaceChildren();
        if (!rows.length) {
          const empty = document.createElement('tr');
          const cell = document.createElement('td');
          cell.colSpan = Math.max(1, headers.length);
          cell.textContent = 'No records yet.';
          empty.appendChild(cell);
          body.appendChild(empty);
          return;
        }
        const columnIds = Object.keys(rows[0].values || {});
        for (const row of rows) {
          const tr = document.createElement('tr');
          for (const columnId of columnIds) {
            const td = document.createElement('td');
            td.textContent = display(row.values[columnId]);
            tr.appendChild(td);
          }
          body.appendChild(tr);
        }
      };
      sdk.subscribe(render);
    }
  }
  const form = document.querySelector('main[data-sulla-sheet-id] form');
  if (form) {
    let submitting = false;
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    form.appendChild(status);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submitting) return;
      submitting = true;
      const submitButton = form.querySelector('button[type="submit"]');
      if (submitButton) submitButton.disabled = true;
      const values = {};
      for (const input of Array.from(form.querySelectorAll('[data-column-id]'))) {
        const columnId = input.getAttribute('data-column-id');
        if (!columnId) continue;
        if (input.type === 'checkbox') values[columnId] = input.checked;
        else if (input.type === 'number') values[columnId] = input.value === '' ? '' : Number(input.value);
        else values[columnId] = input.value;
      }
      status.textContent = 'Submitting…';
      try {
        await sdk.addRow(values);
        form.reset();
        status.textContent = 'Submitted.';
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : 'The row could not be saved.';
      } finally {
        submitting = false;
        if (submitButton) submitButton.disabled = false;
      }
    });
  }
  parent.postMessage({ type: 'sulla-sheet:hello', requestId: helloRequestId }, '*');
})();`;
  }
}
