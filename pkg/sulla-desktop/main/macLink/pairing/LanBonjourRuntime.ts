// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';

export interface LanBonjourInterface {
  name: string;
  index: number;
}

export interface LanBonjourProcess {
  stop(): void;
}

export interface LanBonjourRuntime {
  interfaces(): Promise<LanBonjourInterface[]>;
  start(args: string[], onOutput: (text: string) => void, onError: (error: Error) => void): LanBonjourProcess;
  isLanAddress(address: string): boolean;
  watchInterfaces(listener: () => void): () => void;
}

/** Thin, injectable adapter over macOS's interface-scoped mDNSResponder CLI. */
export class SystemLanBonjourRuntime implements LanBonjourRuntime {
  private readonly interfaceListeners = new Set<() => void>();
  private interfaceTimer?: ReturnType<typeof setInterval>;
  private interfaceSnapshot = '';

  async interfaces(): Promise<LanBonjourInterface[]> {
    if (process.platform !== 'darwin') return [];
    const indices = await this.interfaceIndexes();
    return Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) => {
      const index = indices.get(name);
      if (index === undefined || !/^(?:en\d+|bridge\d+)$/.test(name) || !addresses?.some(address => !address.internal && this.isLanAddress(address.address))) return [];
      return [{ name, index }];
    });
  }

  start(args: string[], onOutput: (text: string) => void, onError: (error: Error) => void): LanBonjourProcess {
    const child = spawn('/usr/bin/dns-sd', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => onOutput(text));
    child.stderr?.on('data', (text: string) => {
      const message = text.trim();
      if (message) onError(new Error(message));
    });
    child.once('error', onError);
    return new SystemLanBonjourProcess(child);
  }

  isLanAddress(address: string): boolean {
    const value = address.trim().toLowerCase().split('%', 1)[0].replace(/^::ffff:/, '');
    const octets = value.split('.').map(Number);
    if (octets.length === 4 && octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255)) {
      const [first, second] = octets;
      const tailnet = first === 100 && second >= 64 && second <= 127;
      return !tailnet && (first === 10 || (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168));
    }
    if (value.startsWith('fd7a:115c:a1e0:')) return false;
    // The dedicated MacLink listener currently binds LAN IPv4 addresses only.
    // Keep discovery candidates aligned with that host until it supports IPv6.
    return false;
  }

  watchInterfaces(listener: () => void): () => void {
    this.interfaceListeners.add(listener);
    if (!this.interfaceTimer) {
      this.interfaceSnapshot = JSON.stringify(os.networkInterfaces());
      this.interfaceTimer = setInterval(() => this.checkInterfaceSnapshot(), 5_000);
      this.interfaceTimer.unref?.();
    }
    return () => {
      this.interfaceListeners.delete(listener);
      if (this.interfaceListeners.size === 0 && this.interfaceTimer) {
        clearInterval(this.interfaceTimer);
        this.interfaceTimer = undefined;
      }
    };
  }

  private async interfaceIndexes(): Promise<Map<string, number>> {
    return new Promise((resolve, reject) => {
      execFile('/sbin/ifconfig', ['-a'], { encoding: 'utf8', timeout: 5_000 }, (error, stdout) => {
        if (error) { reject(error); return }
        const indices = new Map<string, number>();
        for (const line of stdout.split(/\r?\n/)) {
          const match = line.match(/^([a-zA-Z][a-zA-Z0-9_.-]*):[^\n]*\bindex\s+(\d+)/);
          if (match) indices.set(match[1], Number(match[2]));
        }
        resolve(indices);
      });
    });
  }

  private checkInterfaceSnapshot(): void {
    const next = JSON.stringify(os.networkInterfaces());
    if (next === this.interfaceSnapshot) return;
    this.interfaceSnapshot = next;
    for (const listener of this.interfaceListeners) {
      try { listener() } catch { /* Network observers are isolated. */ }
    }
  }
}

class SystemLanBonjourProcess implements LanBonjourProcess {
  private stopped = false;

  constructor(private readonly child: ChildProcess) {}

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM');
  }
}
