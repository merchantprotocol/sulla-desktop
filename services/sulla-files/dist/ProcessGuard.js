// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
export class ProcessGuard {
    #name;
    #shutdownTimeoutMs;
    #host;
    #log;
    #exiting = false;
    constructor(options) {
        this.#name = options.name;
        // Docker waits 10 s after SIGTERM before SIGKILL; finish inside that.
        this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? 8_000;
        this.#host = options.host ?? process;
        this.#log = options.log ?? console;
    }
    /** Exit non-zero on any crash so Docker restarts the container. */
    catchCrashes() {
        this.#host.on('uncaughtException', error => this.fatal('uncaught exception', error));
        this.#host.on('unhandledRejection', error => this.fatal('unhandled rejection', error));
        return this;
    }
    /** Run `shutdown` once on SIGTERM/SIGINT and always exit, within the deadline. */
    handleSignals(shutdown) {
        for (const signal of ['SIGTERM', 'SIGINT']) {
            this.#host.once(signal, () => { void this.shutdown(signal, shutdown); });
        }
        return this;
    }
    /** The service cannot continue (a lost dependency it cannot recover): log once and exit 1. */
    fatal(reason, error) {
        if (this.#exiting)
            return;
        this.#exiting = true;
        this.#log.error(`[${this.#name}] fatal: ${reason}; exiting so the container restarts`, error ?? '');
        this.#host.exit(1);
    }
    async shutdown(signal, shutdown) {
        if (this.#exiting)
            return;
        this.#exiting = true;
        const deadline = setTimeout(() => {
            this.#log.error(`[${this.#name}] shutdown after ${signal} did not finish in ${this.#shutdownTimeoutMs} ms; forcing exit`);
            this.#host.exit(1);
        }, this.#shutdownTimeoutMs);
        try {
            await shutdown();
            clearTimeout(deadline);
            this.#host.exit(0);
        }
        catch (error) {
            clearTimeout(deadline);
            this.#log.error(`[${this.#name}] shutdown after ${signal} failed:`, error);
            this.#host.exit(1);
        }
    }
}
