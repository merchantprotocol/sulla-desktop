// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Validates cloud enrollment snapshots and provisions local collection key material. */
export class OrgCollectionEnrollment {
    repository;
    config;
    constructor(repository, config) {
        this.repository = repository;
        this.config = config;
    }
    async enroll(input) {
        this.validate(input);
        const keyring = this.config.keyring;
        if (!keyring?.unlocked)
            throw Object.assign(new Error('Files keyring must be unlocked'), { status: 423 });
        return this.repository.enroll({ ...input, userId: this.config.userId }, client => keyring.create(input.collectionId, client));
    }
    async updateLevel(collectionId, level) {
        if (!this.level(level))
            throw Object.assign(new Error('invalid collection level'), { status: 400 });
        return this.repository.updateLevel(collectionId, this.config.userId, level);
    }
    unenroll(collectionId) { return this.repository.unenroll(collectionId, this.config.userId); }
    list() { return this.repository.list(this.config.userId); }
    validate(input) {
        if (!input.collectionId || !input.orgId || !input.orgName || !input.name || !input.creatorUserId || !this.level(input.level))
            throw Object.assign(new Error('invalid organization collection enrollment'), { status: 400 });
    }
    level(value) { return ['none', 'view', 'edit', 'manage'].includes(value); }
}
