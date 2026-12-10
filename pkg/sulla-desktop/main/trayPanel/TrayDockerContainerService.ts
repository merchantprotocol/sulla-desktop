// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ContainerEngineClient } from '@pkg/backend/containerClient';

export type TrayDockerState = 'running' | 'stopped' | 'starting' | 'error';

export interface TrayDockerContainer {
  name: string;
  image: string;
  state: 'running' | 'stopped';
  status: string;
}

export interface TrayDockerSnapshot {
  state: TrayDockerState;
  containers: TrayDockerContainer[];
}

type DockerCliClient = Pick<ContainerEngineClient, 'runClient'>;
type DockerCliClientReader = () => DockerCliClient | undefined | Promise<DockerCliClient | undefined>;

/** Read-only container listing on the same configured Docker runtime client as the Docker tab. */
export class TrayDockerContainerService {
  private activeProcess: ReturnType<DockerCliClient['runClient']> | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlightList: Promise<TrayDockerSnapshot> | undefined;

  constructor(
    private readonly getClient: DockerCliClientReader,
    private readonly getBackendState: () => string,
    private readonly timeoutMs = 2_700,
  ) {}

  async list(): Promise<TrayDockerSnapshot> {
    if (this.inFlightList) return this.inFlightList;

    const request = this.readSnapshot();
    this.inFlightList = request;
    try {
      return await request;
    } finally {
      if (this.inFlightList === request) this.inFlightList = undefined;
    }
  }

  private async readSnapshot(): Promise<TrayDockerSnapshot> {
    const state = this.readState(this.getBackendState());
    if (state !== 'running') return { state, containers: [] };

    const client = await this.getClient();
    if (!client) return { state: 'starting', containers: [] };
    if (this.activeProcess) return { state: 'error', containers: [] };

    try {
      const stdout = await this.runList(client);
      return { state: 'running', containers: this.parseContainers(stdout) };
    } catch {
      return { state: 'error', containers: [] };
    }
  }

  cancel(): void {
    if (!this.activeProcess) return;
    this.activeProcess.kill('SIGTERM');
    this.killTimer = setTimeout(() => this.activeProcess?.kill('SIGKILL'), 100);
  }

  private readState(state: string): TrayDockerState {
    if (state === 'STARTED' || state === 'DISABLED' || state === 'running') return 'running';
    if (state === 'STOPPED' || state === 'stopped') return 'stopped';
    if (state === 'ERROR' || state === 'error') return 'error';
    return 'starting';
  }

  private parseContainers(stdout: string): TrayDockerContainer[] {
    return stdout.split(/\r?\n/).filter(Boolean).flatMap((line) => {
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        const name = String(row.Names ?? row.Name ?? '').replace(/^\//, '');
        const image = String(row.Image ?? '');
        const status = String(row.Status ?? row.State ?? '');
        if (!name) return [];
        const rawState = String(row.State ?? '');
        const running = rawState.toLowerCase() === 'running' || /^up\b/i.test(status);
        return [{ name, image, state: running ? 'running' as const : 'stopped' as const, status: status || (running ? 'Running' : 'Stopped') }];
      } catch {
        return [];
      }
    });
  }

  private runList(client: DockerCliClient): Promise<string> {
    // This is the same command Docker.vue uses in loadRowInfo() (Docker.vue:243).
    const process = client.runClient(['ps', '-a', '--no-trunc', '--format={{json .}}'], 'stream');
    this.activeProcess = process;

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let finished = false;
      let timedOut = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const timeout = setTimeout(() => {
        timedOut = true;
        process.kill('SIGTERM');
        killTimer = setTimeout(() => process.kill('SIGKILL'), 100);
        finish(new Error('Docker request timed out'));
      }, this.timeoutMs);

      const cleanup = (processEnded = false) => {
        clearTimeout(timeout);
        if (processEnded) {
          if (killTimer) clearTimeout(killTimer);
          if (this.killTimer) clearTimeout(this.killTimer);
          if (this.activeProcess === process) this.activeProcess = undefined;
        } else if (!timedOut && killTimer) {
          clearTimeout(killTimer);
        }
      };
      const finish = (error?: Error, output?: string, processEnded = false) => {
        if (finished) return;
        finished = true;
        cleanup(processEnded);
        if (error) reject(error);
        else resolve(output ?? '');
      };

      process.stdout.on('data', chunk => { stdout += String(chunk); });
      process.stderr.on('data', chunk => { stderr += String(chunk); });
      process.once('error', error => finish(error, undefined, true));
      process.once('close', (code, signal) => {
        if (timedOut) {
          if (killTimer) clearTimeout(killTimer);
          if (this.killTimer) clearTimeout(this.killTimer);
          if (this.activeProcess === process) this.activeProcess = undefined;
          return;
        }
        if (code === 0 && !signal) finish(undefined, stdout, true);
        else finish(new Error(stderr || 'Docker is unavailable'), undefined, true);
      });
    });
  }
}
