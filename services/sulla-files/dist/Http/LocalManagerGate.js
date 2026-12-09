// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { HttpError } from './HttpError.js';
/** The desktop-only local manager behind the Files mount and native sources; 404 where it is unavailable. */
export class LocalManagerGate {
    config;
    manager;
    constructor(config, manager) {
        this.config = config;
        this.manager = manager;
    }
    fuseExperiment = () => {
        if (!this.config.fuseExperiment || !this.manager || this.config.mode !== 'desktop')
            throw new HttpError(404, 'experimental Files mount is unavailable');
        return this.manager;
    };
    nativeSources = () => {
        if (!this.manager || this.config.mode !== 'desktop')
            throw new HttpError(404, 'native Files sources are unavailable');
        return this.manager;
    };
}
