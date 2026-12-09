// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { randomUUID } from 'node:crypto';
/** Main polls this authenticated local queue; no container-to-host listener is needed. */
export class BackupRuntimeRequests {
    pending = new Map();
    list() { return [...this.pending].map(([id, item]) => ({ id, destinationId: item.destinationId, action: item.action })); }
    prepare(destinationId, action = 'mount') {
        return new Promise((resolve, reject) => {
            const id = randomUUID();
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Desktop backup mount preparation timed out')); }, 3 * 60_000);
            this.pending.set(id, { destinationId, action, resolve, reject, timer });
        });
    }
    complete(id, ok) {
        const item = this.pending.get(id);
        if (!item)
            return false;
        this.pending.delete(id);
        clearTimeout(item.timer);
        if (ok)
            item.resolve();
        else
            item.reject(new Error('Desktop could not mount the NAS share; check the share and Vault credentials'));
        return true;
    }
    stop() { for (const id of this.pending.keys())
        this.complete(id, false); }
}
