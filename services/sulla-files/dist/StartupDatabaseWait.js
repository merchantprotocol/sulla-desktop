// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
export class StartupDatabaseWait {
    static #transientNetworkCodes = new Set([
        'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
    ]);
    #name;
    #deadlineMs;
    #initialDelayMs;
    #maxDelayMs;
    #sleep;
    #now;
    #log;
    constructor(options) {
        this.#name = options.name;
        this.#deadlineMs = options.deadlineMs ?? 180_000;
        this.#initialDelayMs = options.initialDelayMs ?? 500;
        this.#maxDelayMs = options.maxDelayMs ?? 5_000;
        this.#sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
        this.#now = options.now ?? Date.now;
        this.#log = options.log ?? console;
    }
    /** Postgres is not reachable yet (starting, restarting, or its DNS name not registered). */
    static isUnreachable(error) {
        const e = error;
        if (!e || typeof e !== 'object')
            return false;
        const code = typeof e.code === 'string' ? e.code : '';
        // 57P01-3 shutdown / crash / cannot connect now, 08xxx connection exceptions, 53300 too many connections.
        if (/^(57P0[123]|08|53300)/.test(code) || StartupDatabaseWait.#transientNetworkCodes.has(code))
            return true;
        if (Array.isArray(e.errors) && e.errors.length && e.errors.every(inner => StartupDatabaseWait.isUnreachable(inner)))
            return true;
        return typeof e.message === 'string' && /Connection terminated|connection.*(?:closed|ended)|timeout exceeded when trying to connect/i.test(e.message);
    }
    /** Run `probe` until it succeeds; retry only while Postgres is unreachable and the deadline has not passed. */
    async until(label, probe) {
        const startedAt = this.#now();
        for (let attempt = 1;; attempt++) {
            try {
                const result = await probe();
                if (attempt > 1)
                    this.#log.log(`[${this.#name}] Postgres reachable for ${label} after ${attempt} attempts`);
                return result;
            }
            catch (error) {
                if (!StartupDatabaseWait.isUnreachable(error))
                    throw error;
                const delay = Math.min(this.#initialDelayMs * 2 ** Math.min(attempt - 1, 10), this.#maxDelayMs);
                if (this.#now() - startedAt + delay > this.#deadlineMs)
                    throw error;
                // First miss, then about once a minute: a slow Postgres start is one line, not a flood.
                if (attempt === 1 || attempt % 12 === 0) {
                    this.#log.warn(`[${this.#name}] waiting for Postgres during ${label} (attempt ${attempt}: ${StartupDatabaseWait.#describe(error)}); retrying`);
                }
                await this.#sleep(delay);
            }
        }
    }
    static #describe(error) {
        const e = error;
        return [e?.code, e?.message?.split('\n')[0]].filter(Boolean).join(' ') || 'unknown error';
    }
}
