// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { onMounted, onUnmounted, ref, type Ref } from 'vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

type DecisionCountIpc = Pick<typeof ipcRenderer, 'invoke' | 'on' | 'removeListener'>;
const RECONCILE_INTERVAL_MS = 60_000;

/** Count-only shell bridge; it deliberately never reads decision records in the shell. */
export class DecisionCountStore {
  readonly count: Ref<number> = ref(0);
  private timer?: ReturnType<typeof setInterval>;
  private generation = 0;
  private consumers = 0;
  private inFlight?: Promise<void>;
  private dirty = false;
  private readonly changed = () => { void this.refresh() };

  constructor(private readonly ipc: DecisionCountIpc) {}

  attach(): void {
    if (this.consumers++) return;
    this.ipc.on('decisions:count-changed' as any, this.changed as any);
    void this.refresh();
    this.timer = setInterval(() => { void this.refresh() }, RECONCILE_INTERVAL_MS);
  }

  detach(): void {
    if (!this.consumers || --this.consumers) return;
    this.generation++;
    this.dirty = false;
    this.inFlight = undefined;
    this.ipc.removeListener('decisions:count-changed' as any, this.changed as any);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  readonly refresh = (): Promise<void> => {
    if (this.inFlight) {
      this.dirty = true;
      return this.inFlight;
    }
    const generation = this.generation;
    this.inFlight = this.ipc.invoke('decisions:pending-count' as any).then(value => {
      if (generation === this.generation) this.count.value = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }).catch(() => {
      if (generation === this.generation) this.count.value = 0;
    }).finally(() => {
      if (generation !== this.generation) return;
      this.inFlight = undefined;
      if (this.consumers && this.dirty) {
        this.dirty = false;
        void this.refresh();
      }
    });
    return this.inFlight;
  };
}

export function useDecisionCount() {
  const store = new DecisionCountStore(ipcRenderer);
  onMounted(() => store.attach());
  onUnmounted(() => store.detach());
  return { count: store.count };
}
