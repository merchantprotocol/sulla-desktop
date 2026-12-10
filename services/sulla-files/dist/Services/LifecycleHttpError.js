// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** HTTP-status errors and actor checks shared by the document lifecycle services. */
export class LifecycleHttpError {
    static of(status, message) {
        return Object.assign(new Error(message), { status });
    }
    static isAgent(actor) { return Boolean(actor.agentId || actor.jobId || actor.threadId); }
}
