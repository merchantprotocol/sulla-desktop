// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VMExecutor } from '../backend';
import {
  ContainerHealPlanner, DOCKER_MANAGED_CONTAINERS, describeHealAction, type HealAction, type ManagedContainerRow,
  UserStoppedContainers,
} from '../sullaContainerHealth';

export interface ManagedServiceEntry { service: string; container: string }
type FilesLifecycle = (target: ManagedServiceEntry, heal: (definitionDrifted: boolean) => Promise<void>, checkpoint: () => void) => Promise<void>;
// Warn before the Vault's Docker healthcheck timeout (3 s) turns a slow pass unhealthy.
const VAULT_SLOW_HEALTH_CHECK_MS = 2_000;

/**
 * Keep managed containers honest: every minute, heal containers that Docker reports
 * unhealthy (or restart-looping) past their grace period: restart first, then recreate
 * if needed (see ContainerHealPlanner). A running Vault is never health-restarted; only a
 * missing or exited Vault goes through ordinary Compose start reconciliation. Covers the
 * sulla compose project and the containers Desktop runs directly (the agent host relay).
 * The Files adapter's stale guest mount is handled by the Files mount manager, not here.
 */
export class ManagedContainerHealthWatcher {
  #lastVaultHealthWarningKey?: string;

  constructor(
    private readonly guest: Pick<VMExecutor, 'execCommand'>,
    private readonly userStopped: UserStoppedContainers,
    /** Rebuilds the agent host relay; it is never recreated by compose. */
    private readonly repairHostRelay: () => Promise<void>,
    /** True for the error that ends a managed-services generation. */
    private readonly isCancellation: (error: unknown) => boolean,
    private readonly healPlanner = new ContainerHealPlanner(),
    /** Securely re-unlock Files after its container loses the in-memory key. */
    private readonly onFilesRestarted: () => Promise<void> = async() => undefined,
    private readonly withFilesLifecycle: FilesLifecycle = (_target, heal) => heal(false),
  ) {}

  watch(
    assertGeneration: () => void,
    composeCommand: string[],
    desired: ReadonlyArray<ManagedServiceEntry>,
    onMissing: (missing: ManagedServiceEntry[]) => void,
  ): void {
    this.healPlanner.reset();
    this.#lastVaultHealthWarningKey = undefined;
    let ticking = false;
    let lastMissing = '';
    const tick = async(): Promise<void> => {
      assertGeneration();
      const listing = await this.guest.execCommand(
        { capture: true, root: true, expectFailure: true }, 'docker', 'ps', '-a',
        '--format', '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}',
      );
      const rows: ManagedContainerRow[] = [];

      for (const line of listing.split('\n').filter(Boolean)) {
        const [container, project, service] = line.split('\t');
        const managedBy = project === 'sulla' ? 'compose' : DOCKER_MANAGED_CONTAINERS.includes(container) ? 'docker' : undefined;

        if (!managedBy) continue;
        const measureVaultHealth = container === 'sulla_vault' || service === 'sulla_vault';
        const stateFormat = measureVaultHealth
          // Emit only the latest timestamps. Health.Log.Output may contain sensitive response text.
          ? '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.StartedAt}} {{ $lastStart := "" }}{{ $lastEnd := "" }}{{if .State.Health}}{{range .State.Health.Log}}{{ $lastStart = json .Start }}{{ $lastEnd = json .End }}{{end}}{{end}}{{$lastStart}} {{$lastEnd}}'
          : '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.StartedAt}}';
        const state = (await this.guest.execCommand(
          { capture: true, root: true, expectFailure: true }, 'docker', 'inspect', '--format', stateFormat, container,
        ).catch(() => '')).trim().split(/\s+/);

        if (state.length < 3) continue;
        const [containerState, health, startedAt] = state;
        if (!containerState || !health || !startedAt) continue;
        rows.push({
          container, service: managedBy === 'compose' ? service : container, managedBy,
          state: containerState, health, runningForMs: Date.now() - Date.parse(startedAt), ...this.latestHealthCheck(state[3], state[4]),
        });
      }
      for (const row of rows) this.reportVaultHealth(row);
      // Missing, or stopped for good (exited/dead is not restart-looping, so
      // the unhealthy check below leaves it alone).
      const present = new Set(rows.filter(row => row.state !== 'exited' && row.state !== 'dead').map(row => row.container));
      // A container the person stopped from the Docker tab is not missing; it stays stopped.
      const missing = this.userStopped.withoutStopped(desired.filter(entry => !present.has(entry.container)));

      const missingKey = missing.map(entry => entry.container).join(', ');

      if (missingKey !== lastMissing) {
        if (missingKey) console.warn(`[Sulla] ${ missingKey } not running; reconciling`);
        lastMissing = missingKey;
      }
      if (missing.length) onMissing(missing);
      for (const action of this.healPlanner.plan(rows.filter(row => !this.userStopped.has(row.container)))) {
        console.warn(describeHealAction(action));
        await this.runHealAction(action, composeCommand, assertGeneration)
          .catch(error => console.warn(`[Sulla] Could not ${ action.kind } ${ action.container }:`, (error as Error).message?.split('\n')[0]));
      }
    };
    // A failed tick is logged and the next one runs as usual; only the end
    // of the generation stops the watch. Ticks never overlap.
    const run = (): void => {
      if (ticking) return;
      ticking = true;
      tick().catch((error) => {
        if (this.isCancellation(error)) clearInterval(timer);
        else console.warn('[Sulla] Container health check failed; retrying next minute:', (error as Error)?.message?.split('\n')[0]);
      }).finally(() => { ticking = false });
    };
    const timer = setInterval(run, 60_000);

    timer.unref?.();
    // Containers that survived a crash can be broken before Desktop even starts: sweep once soon
    // after startup settles instead of waiting a full interval.
    setTimeout(run, 45_000).unref?.();
  }

  /** Run one planned heal. The host relay is rebuilt by its launcher, never by compose. */
  async runHealAction(action: HealAction, composeCommand: string[], checkpoint = () => {}): Promise<void> {
    if (action.kind === 'give-up') return;
    if (action.container === 'sulla_vault' || action.service === 'sulla_vault') {
      console.warn(`[Sulla] Refusing automatic ${ action.kind } for sulla_vault; health-driven Vault restarts and recreates are disabled.`);

      return;
    }
    if (action.container === 'sulla_files' || action.service === 'sulla_files') {
      await this.withFilesLifecycle({ container: action.container, service: 'sulla_files' }, async(drifted) => {
        if (action.kind === 'restart' && !drifted) {
          await this.guest.execCommand({ root: true }, 'docker', 'restart', '--time', '10', action.container);
        } else {
          // A Docker restart cannot pick up a changed Compose environment.
          await this.guest.execCommand({ root: true }, ...composeCommand, 'up', '-d', '--no-deps', '--force-recreate', 'sulla_files');
        }
        await this.onFilesRestarted();
      }, checkpoint);

      return;
    }
    if (action.kind === 'restart') {
      await this.guest.execCommand({ root: true }, 'docker', 'restart', '--time', '10', action.container);

      return;
    }
    if (action.managedBy === 'docker') {
      await this.repairHostRelay();

      return;
    }
    await this.guest.execCommand({ root: true }, ...composeCommand, 'up', '-d', '--no-deps', '--force-recreate', action.service);
  }

  private latestHealthCheck(startedAtJson?: string, endedAtJson?: string): Pick<ManagedContainerRow, 'healthCheckLatencyMs' | 'healthCheckEndedAt'> {
    const startedAtText = this.parseHealthTimestamp(startedAtJson);
    const endedAtText = this.parseHealthTimestamp(endedAtJson);
    if (!startedAtText || !endedAtText) return {};

    const startedAt = Date.parse(startedAtText);
    const endedAt = Date.parse(endedAtText);

    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt || endedAt <= 0) return {};

    return { healthCheckLatencyMs: endedAt - startedAt, healthCheckEndedAt: endedAtText };
  }

  private parseHealthTimestamp(value?: string): string | undefined {
    if (!value) return undefined;
    try {
      const timestamp: unknown = JSON.parse(value);

      return typeof timestamp === 'string' ? timestamp : undefined;
    } catch {
      return undefined;
    }
  }

  private reportVaultHealth(row: ManagedContainerRow): void {
    if (row.container !== 'sulla_vault' && row.service !== 'sulla_vault') return;

    const shouldWarn = row.state === 'running'
      && (row.health === 'unhealthy' || row.health === 'starting'
        || (row.healthCheckLatencyMs !== undefined && row.healthCheckLatencyMs >= VAULT_SLOW_HEALTH_CHECK_MS));

    if (!shouldWarn) {
      this.#lastVaultHealthWarningKey = undefined;

      return;
    }
    const key = `${ row.health }:${ row.healthCheckEndedAt ?? row.healthCheckLatencyMs ?? 'unavailable' }`;

    if (key === this.#lastVaultHealthWarningKey) return;
    this.#lastVaultHealthWarningKey = key;
    const measurement = row.healthCheckLatencyMs === undefined
      ? 'last health-check latency unavailable'
      : `last health check took ${ row.healthCheckLatencyMs } ms`;
    const speed = row.healthCheckLatencyMs !== undefined && row.healthCheckLatencyMs >= VAULT_SLOW_HEALTH_CHECK_MS ? ' (slow)' : '';

    console.warn(`[Sulla] sulla_vault is running but health is ${ row.health }${ speed }; ${ measurement } (container running for ${ Math.round(row.runningForMs / 1_000) } s). leaving it alone; automatic restart/recreate is disabled.`);
  }
}
