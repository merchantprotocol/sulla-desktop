// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Allow only synthetic loopback TCP and disable UDP for the exact-image test process. */
export class TestOnlyEgressBoundary {
  constructor(upstreamOrigin, databaseUrl, socketPrototype, datagramSocketPrototype) {
    const upstream = new URL(upstreamOrigin);
    const database = new URL(databaseUrl);
    if (upstream.protocol !== 'https:' || upstream.hostname !== 'api.openai.com' || !upstream.port || upstreamOrigin !== upstream.origin) {
      throw new Error('T1 egress boundary refused: synthetic upstream endpoint is invalid');
    }
    if (database.protocol !== 'postgresql:' || database.hostname !== '127.0.0.1' || Number(database.port) !== 55_432) {
      throw new Error('T1 egress boundary refused: synthetic PostgreSQL endpoint is invalid');
    }
    if (!socketPrototype || typeof socketPrototype.connect !== 'function') {
      throw new Error('T1 egress boundary refused: Node TCP socket hook is unavailable');
    }
    if (!datagramSocketPrototype || ['bind', 'connect', 'send'].some(method => typeof datagramSocketPrototype[method] !== 'function')) {
      throw new Error('T1 egress boundary refused: Node UDP socket hooks are unavailable');
    }
    this.upstreamPort = Number(upstream.port);
    this.databasePort = Number(database.port);
    this.socketPrototype = socketPrototype;
    this.datagramSocketPrototype = datagramSocketPrototype;
    this.originalConnect = undefined;
    this.guardedConnect = undefined;
    this.originalDatagramMethods = [];
    this.loopbackLookup = this.lookupSyntheticLoopback.bind(this);
  }

  install() {
    if (this.originalConnect) throw new Error('T1 egress boundary refused: TCP socket hook is already installed');
    const original = this.socketPrototype.connect;
    const boundary = this;
    const guarded = function(...args) {
      const parsed = boundary.parseConnectArgs(args);
      const kind = boundary.allowedConnection(parsed.options);
      if (!kind) throw new Error('T1 egress denied: only synthetic loopback upstream and PostgreSQL sockets are allowed');
      const connectArgs = [...args];
      if (kind === 'upstream') {
        if (parsed.objectForm) connectArgs[0] = { ...parsed.options, host: 'api.openai.com', lookup: boundary.loopbackLookup, family: 4 };
        else connectArgs.splice(0, connectArgs.length, { ...parsed.options, lookup: boundary.loopbackLookup, family: 4 }, ...parsed.trailingArgs);
      }
      return Reflect.apply(original, this, connectArgs);
    };
    this.originalConnect = original;
    this.guardedConnect = guarded;
    this.socketPrototype.connect = guarded;
    for (const method of ['bind', 'connect', 'send']) {
      const previous = this.datagramSocketPrototype[method];
      const denied = function() { throw new Error('T1 egress denied: UDP sockets are disabled'); };
      this.originalDatagramMethods.push({ method, previous, denied });
      this.datagramSocketPrototype[method] = denied;
    }
    return this;
  }

  close() {
    if (!this.originalConnect) return;
    if (this.socketPrototype.connect === this.guardedConnect) this.socketPrototype.connect = this.originalConnect;
    for (const { method, previous, denied } of this.originalDatagramMethods) {
      if (this.datagramSocketPrototype[method] === denied) this.datagramSocketPrototype[method] = previous;
    }
    this.originalConnect = undefined;
    this.guardedConnect = undefined;
    this.originalDatagramMethods = [];
  }

  parseConnectArgs(args) {
    const [first, second, ...rest] = args;
    if (first && typeof first === 'object') return { options: first, objectForm: true, trailingArgs: args.slice(1) };
    if (typeof first === 'number') {
      return {
        options: { port: first, host: typeof second === 'string' ? second : '' },
        objectForm: false,
        trailingArgs: typeof second === 'string' ? rest : [second, ...rest],
      };
    }
    return { options: { path: typeof first === 'string' ? first : undefined }, objectForm: false, trailingArgs: args.slice(1) };
  }

  allowedConnection(options) {
    const host = String(options.host ?? '').replace(/^\[|\]$/g, '').toLowerCase();
    const hostname = String(options.hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(options.port);
    if (!host || (hostname && hostname !== host) || options.path) return null;
    if (host === '127.0.0.1' && port === this.databasePort) return 'database';
    if (host === 'api.openai.com' && port === this.upstreamPort) return 'upstream';
    return null;
  }

  lookupSyntheticLoopback(_hostname, options, callback) {
    const done = typeof options === 'function' ? options : callback;
    if (typeof done !== 'function') throw new Error('T1 egress denied: synthetic loopback lookup callback is missing');
    if (options && typeof options === 'object' && options.all === true) {
      done(null, [{ address: '127.0.0.1', family: 4 }]);
      return;
    }
    done(null, '127.0.0.1', 4);
  }
}
