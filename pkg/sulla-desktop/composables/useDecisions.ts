// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, onMounted, onUnmounted, ref, type Ref } from 'vue';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

type DecisionsIpc = Pick<typeof ipcRenderer, 'invoke' | 'on' | 'removeListener'>;

const HINT_COALESCE_MS = 150;
const RECONCILE_INTERVAL_MS = 30_000;

/** Window-wide decisions list: one IPC subscription and one poll timer for every consumer. */
export class DecisionsStore {
  private static instance: DecisionsStore | null = null;

  /** The single store every component in this window shares. */
  static shared(): DecisionsStore {
    if (!DecisionsStore.instance) DecisionsStore.instance = new DecisionsStore(ipcRenderer);

    return DecisionsStore.instance;
  }

  readonly records: Ref<DecisionRecord[]> = ref([]);
  readonly error = ref('');
  readonly now = ref(Date.now());
  private consumers = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private scheduledAt = Infinity;
  private generation = 0;
  private dirty = false;
  private inFlight?: Promise<void>;
  private readonly actionability = new DecisionActionability();
  private readonly changed = () => {
    if (!this.consumers) return;
    if (this.inFlight) this.dirty = true;
    else this.schedule(HINT_COALESCE_MS);
  };

  constructor(private readonly ipc: DecisionsIpc) {}

  readonly refresh = (): Promise<void> => {
    if (this.inFlight) {
      this.dirty = true;
      return this.inFlight;
    }
    clearTimeout(this.timer);
    this.scheduledAt = Infinity;
    this.now.value = Date.now();
    const generation = this.generation;
    this.inFlight = this.load(generation).finally(() => {
      if (generation !== this.generation) return;
      this.inFlight = undefined;
      if (!this.consumers) return;
      if (this.dirty) {
        this.dirty = false;
        this.schedule(HINT_COALESCE_MS);
      } else {
        // Events are hints, not patches. Only the durable ranking knows
        // which unseen row belongs at the cutoff (or which row was deleted).
        const now = Date.now();
        this.now.value = now;
        const deadline = this.records.value.reduce((next, row) =>
          this.actionability.hasExpiry(row) && ['pending', 'deferred'].includes(row.status) && row.expiresAt > now
            ? Math.min(next, row.expiresAt) : next, now + RECONCILE_INTERVAL_MS);
        this.schedule(deadline - now);
      }
    });
    return this.inFlight;
  };

  private async load(generation: number): Promise<void> {
    try {
      const records = await this.ipc.invoke('decisions:list');
      if (generation !== this.generation) return;
      this.records.value = records;
      this.error.value = '';
    } catch {
      if (generation === this.generation) this.error.value = 'Could not refresh decisions. Try again.';
    }
  }

  private schedule(delay: number): void {
    const at = Date.now() + delay;
    if (at >= this.scheduledAt) return;
    clearTimeout(this.timer);
    this.scheduledAt = at;
    this.timer = setTimeout(() => { void this.refresh() }, delay);
  }

  /** First consumer subscribes before loading, so a racing event causes a trailing read. */
  attach(): void {
    if (++this.consumers !== 1) return;
    this.ipc.on('decisions:changed', this.changed);
    void this.refresh();
  }

  /** Last consumer invalidates outstanding replies as well as stopping background work. */
  detach(): void {
    if (!this.consumers || --this.consumers !== 0) return;
    this.generation++;
    this.dirty = false;
    this.inFlight = undefined;
    this.ipc.removeListener('decisions:changed', this.changed);
    clearTimeout(this.timer);
    this.scheduledAt = Infinity;
  }
}

export function useDecisions() {
  const store = DecisionsStore.shared();
  const actionability = new DecisionActionability({ now: () => Date.now() });

  onMounted(() => store.attach());
  onUnmounted(() => store.detach());
  const pending = computed(() => actionability.filterHumanActionable(store.records.value, store.now.value));
  const lateAnswerable = computed(() => actionability.filterLateAnswerable(store.records.value, store.now.value));

  // Pages read the shared predicate here instead of re-deriving status/expiry rules locally.
  return { records: store.records, pending, lateAnswerable, actionability, error: store.error, refresh: store.refresh };
}
