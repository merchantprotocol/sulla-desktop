// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '../database/models/SullaSettingsModel';

/** Which memory engine runs live. 'multi-domain' is the default; 'v7' is the undo. */
export type MemoryEngineName = 'multi-domain' | 'v7';

export interface MemoryEngineState {
  readonly engine:            MemoryEngineName;
  /** Eight singleton domain writers, their inbox notifier and the multi-domain recall. */
  readonly multiDomainActive: boolean;
  /** The legacy v7 post-turn writer (elephant/goldfish sequence). */
  readonly v7WriterActive:    boolean;
  /** The legacy v7 subject-memory recall (brain_memory: human.md, project and skill rules). */
  readonly v7ReaderActive:    boolean;
}

type SettingReader = (key: string, fallback: MemoryEngineName) => Promise<unknown>;

/**
 * The one switch between the multi-domain memory engine and legacy v7.
 * Flipping `memoryEngine` to 'v7' turns the new writers and recall off and v7's
 * writer back on. Neither value deletes, migrates or alters stored memory.
 *
 * In 'multi-domain' mode the v7 reader stays on read-only, because Jonathon's
 * standing rules (human.md, project and skill rules) are only stored in v7 until
 * they are migrated; turning it off would drop them from every agent's prompt.
 * Set V7_READER_STAYS_ON to false to retire the v7 reader as well.
 */
export class MemoryEngineSetting {
  static readonly KEY = 'memoryEngine';
  static readonly DEFAULT: MemoryEngineName = 'multi-domain';
  static readonly V7_READER_STAYS_ON = true;

  constructor(private readonly readSetting: SettingReader = (key, fallback) => SullaSettingsModel.get(key, fallback)) {}

  static normalize(value: unknown): MemoryEngineName {
    return String(value ?? '').trim().toLowerCase() === 'v7' ? 'v7' : MemoryEngineSetting.DEFAULT;
  }

  static stateFor(engine: MemoryEngineName): MemoryEngineState {
    const multiDomain = engine === 'multi-domain';

    return Object.freeze({
      engine,
      multiDomainActive: multiDomain,
      v7WriterActive:    !multiDomain,
      v7ReaderActive:    !multiDomain || MemoryEngineSetting.V7_READER_STAYS_ON,
    });
  }

  /** Never throws: an unreadable setting resolves to the default engine. */
  async resolve(): Promise<MemoryEngineState> {
    try {
      return MemoryEngineSetting.stateFor(MemoryEngineSetting.normalize(await this.readSetting(MemoryEngineSetting.KEY, MemoryEngineSetting.DEFAULT)));
    } catch (error) {
      console.warn('[MemoryEngineSetting] setting unreadable, using default engine:', error instanceof Error ? error.message : String(error));

      return MemoryEngineSetting.stateFor(MemoryEngineSetting.DEFAULT);
    }
  }
}

export const memoryEngineSetting = new MemoryEngineSetting();
