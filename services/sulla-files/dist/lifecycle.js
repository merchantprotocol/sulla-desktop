// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { join } from 'node:path';
import { FilesBootstrapError } from './bootstrapAuthority.js';
import { CapabilityKeyCandidates } from './CapabilityKeyCandidates.js';
import { FilesMasterKeyRejectedError } from './keyring.js';
import { LegacyFilesImporter, LegacyImportContinuationRequiredError, LegacyImportDataError } from './legacyImport.js';
import { runLegacyPreflight } from './legacyPreflight.js';
import { FilesStartupDiagnostics } from './startupDiagnostics.js';
import { FilesBootstrapStateRepository } from './Repositories/FilesBootstrapStateRepository.js';
/** Sole owner of Files key activation, migration, recovery, readiness, and lock ordering. */
export class FilesLifecycle {
    db;
    config;
    keyring;
    hooks;
    keyState;
    queue = Promise.resolve();
    currentGeneration = 0;
    currentState = 'locked';
    failure;
    constructor(db, config, keyring, hooks, keyState = new FilesBootstrapStateRepository(db)) {
        this.db = db;
        this.config = config;
        this.keyring = keyring;
        this.hooks = hooks;
        this.keyState = keyState;
    }
    get generation() { return this.currentGeneration; }
    get ready() { return this.currentState === 'unlocked' && this.keyring.unlocked; }
    status() {
        return {
            state: this.currentState,
            legacyImport: this.config.legacyPreflight?.state ?? 'clear',
            ...(this.failure ? { failure: this.failure } : {}),
        };
    }
    async disposition(hasMasterBlob) {
        const hasState = await this.keyState.hasKeyState();
        if (hasMasterBlob)
            return 'existing';
        if (!hasState) {
            if (await this.keyState.hasProtectedState()) {
                throw new FilesBootstrapError('FILES_MASTER_STATE_INCOMPLETE', 409, 'Files key state is incomplete; fresh key creation was refused');
            }
            return 'create-new';
        }
        if (!await this.recoveryComplete()) {
            throw new FilesBootstrapError('FILES_MASTER_BLOB_REQUIRED', 409, 'Existing Files state requires its OS-protected master');
        }
        return 'recover';
    }
    async recoveryComplete() {
        const unsupported = await this.keyState.hasUnsupportedRecoveryKey();
        const incomplete = await this.keyState.hasIncompleteOwnerBundle();
        const count = await this.keyState.publishedKeyCount();
        return !unsupported && !incomplete && count > 0;
    }
    bootstrap(material, disposition, generation) {
        return this.serial(async () => {
            this.assertGeneration(generation);
            this.currentState = 'starting';
            this.failure = undefined;
            const diagnostics = new FilesStartupDiagnostics();
            let stage = 'bootstrap-state';
            const reportStage = (next) => { stage = next; diagnostics.stage(stage); };
            diagnostics.stage(stage);
            try {
                const hasState = await this.keyState.hasKeyState();
                if (disposition === 'create-new' && hasState)
                    throw new FilesBootstrapError('FILES_BOOTSTRAP_STATE_CHANGED', 409, 'Files key state changed during bootstrap');
                if (disposition === 'recover' && !hasState)
                    throw new FilesBootstrapError('FILES_BOOTSTRAP_STATE_CHANGED', 409, 'Files recovery state changed during bootstrap');
                if (disposition !== 'existing' && await this.disposition(false) !== disposition) {
                    throw new FilesBootstrapError('FILES_BOOTSTRAP_STATE_CHANGED', 409, 'Files key state changed during bootstrap');
                }
                if (this.config.filesRoot) {
                    reportStage('preflight');
                    this.config.legacyPreflight = await runLegacyPreflight(this.db, this.config.filesRoot, { caseInsensitive: this.config.caseInsensitiveRoot });
                }
                let imported = false;
                const containLegacy = async (importer) => {
                    await importer.containFailedSources();
                    reportStage('legacy-import-verification');
                    this.config.legacyPreflight = await runLegacyPreflight(this.db, this.config.filesRoot, { caseInsensitive: this.config.caseInsensitiveRoot });
                    this.failure = { code: 'FILES_LEGACY_IMPORT_QUARANTINED', stage: 'legacy-import' };
                    diagnostics.degraded('legacy-import');
                };
                const containLegacyFailure = async (error, importer) => {
                    if (!(error instanceof LegacyImportDataError))
                        throw error;
                    await containLegacy(importer);
                };
                if (this.config.legacyPreflight?.state === 'secure-import-required') {
                    reportStage('legacy-import');
                    const sourceRoot = this.config.legacyPreflight.protectedPrefix
                        ? join(this.config.filesRoot, this.config.legacyPreflight.protectedPrefix)
                        : this.config.filesRoot;
                    const importer = new LegacyFilesImporter(this.db, sourceRoot, this.config.chunkRoot);
                    if (disposition !== 'existing' || !material.legacyMasterKeys.length) {
                        await containLegacy(importer);
                    }
                    else
                        try {
                            await importer.run(material.masterKey, material.legacyMasterKeys);
                            reportStage('legacy-import-verification');
                            this.config.legacyPreflight = await runLegacyPreflight(this.db, this.config.filesRoot, { caseInsensitive: this.config.caseInsensitiveRoot });
                            if (this.config.legacyPreflight.state !== 'clear')
                                await containLegacy(importer);
                            else
                                imported = true;
                        }
                        catch (error) {
                            await containLegacyFailure(error, importer);
                        }
                }
                else if (this.config.filesRoot) {
                    // A prior import may have committed before its response reached the
                    // helper. Revalidate the durable receipt and every identity mapping
                    // before authorizing retirement of the raw legacy master.
                    reportStage('legacy-import-verification');
                    const sourceRoot = this.config.legacyPreflight?.protectedPrefix
                        ? join(this.config.filesRoot, this.config.legacyPreflight.protectedPrefix)
                        : this.config.filesRoot;
                    const importer = new LegacyFilesImporter(this.db, sourceRoot, this.config.chunkRoot);
                    try {
                        imported = Boolean(await importer.completedResult());
                    }
                    catch (error) {
                        if (!(error instanceof LegacyImportContinuationRequiredError))
                            throw error;
                        if (disposition !== 'existing' || !material.legacyMasterKeys.length) {
                            await containLegacy(importer);
                        }
                        else {
                            reportStage('legacy-import');
                            try {
                                await importer.run(material.masterKey, material.legacyMasterKeys);
                                reportStage('legacy-import-verification');
                                imported = Boolean(await importer.completedResult());
                                if (!imported)
                                    await containLegacy(importer);
                            }
                            catch (continuationError) {
                                await containLegacyFailure(continuationError, importer);
                            }
                        }
                    }
                }
                this.assertGeneration(generation);
                let recovered = disposition === 'recover';
                if (recovered) {
                    reportStage('recovery');
                    if (!this.hooks.recover)
                        throw new FilesBootstrapError('FILES_RECOVERY_UNAVAILABLE', 409, 'Files recovery authority is unavailable');
                    await this.hooks.recover(material.masterKey);
                }
                else {
                    reportStage('keyring');
                    try {
                        await this.keyring.unlock(material.masterKey, CapabilityKeyCandidates.fromConfig(this.config));
                    }
                    catch (error) {
                        if (error instanceof FilesMasterKeyRejectedError) {
                            if (this.config.legacyPreflight?.state !== 'clear' || !this.hooks.recover || !await this.recoveryComplete()) {
                                throw new FilesBootstrapError(error.code, 409, 'Files master key was rejected; existing data was preserved');
                            }
                            this.keyring.close();
                            reportStage('recovery');
                            await this.hooks.recover(material.masterKey);
                            recovered = true;
                        }
                        else {
                            throw error;
                        }
                    }
                }
                this.assertGeneration(generation);
                await this.hooks.initialize(reportStage);
                this.assertGeneration(generation);
                this.currentState = 'unlocked';
                diagnostics.completed(stage);
                return { state: 'unlocked', legacyImport: imported ? 'imported' : 'clear', recovered };
            }
            catch (error) {
                diagnostics.failed(stage, error);
                await this.hooks.stop().catch(cleanupError => diagnostics.cleanupFailed(cleanupError));
                const invalidated = generation !== this.currentGeneration;
                this.currentState = invalidated ? 'locked' : 'error';
                this.failure = invalidated ? undefined : {
                    code: error instanceof FilesBootstrapError ? error.code : 'FILES_STARTUP_FAILED',
                    stage,
                };
                this.keyring.close();
                if (error instanceof FilesBootstrapError)
                    throw error;
                throw new FilesBootstrapError('FILES_STARTUP_FAILED', 503, 'Files secure startup failed; existing data was preserved');
            }
        });
    }
    lock() {
        this.currentGeneration++;
        this.currentState = 'locked';
        // This invalidates pending keyring commits immediately; slow shutdown work remains serialized.
        this.keyring.close();
        return this.serial(async () => { await this.hooks.stop(); this.failure = undefined; });
    }
    assertGeneration(expected) {
        if (expected !== this.currentGeneration)
            throw new FilesBootstrapError('FILES_BOOTSTRAP_CANCELLED', 409, 'Files locked during bootstrap');
    }
    serial(operation) {
        const result = this.queue.then(operation);
        this.queue = result.catch(() => undefined);
        return result;
    }
}
