// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';

export type NetworkInterfaces = ReturnType<typeof networkInterfaces>;

export interface NetworkInterfacesSource {
  list(): NetworkInterfaces;
}

export interface NetworkCommandRunner {
  run(command: string, args: readonly string[], timeoutMs: number): Promise<string | null>;
}

export interface NetworkIdentity {
  key: string;
  gatewayMac: string;
  subnet: string;
  displayName: string | null;
}

export class SystemNetworkInterfacesSource implements NetworkInterfacesSource {
  list(): NetworkInterfaces {
    return networkInterfaces();
  }
}

/** Runs only explicit executables; no command is evaluated by a shell. */
export class ExecFileNetworkCommandRunner implements NetworkCommandRunner {
  run(command: string, args: readonly string[], timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      execFile(command, [...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
        resolve(error ? null : stdout);
      });
    });
  }
}

/** Finds a network identity from the default gateway's hardware address and local subnet. */
export class NetworkIdentityProbe {
  constructor(
    private readonly commands: NetworkCommandRunner,
    private readonly interfaces: NetworkInterfacesSource,
    private readonly platform: string,
    private readonly commandTimeoutMs = 1200,
  ) {}

  async identify(): Promise<NetworkIdentity | null> {
    if (this.platform !== 'darwin') return null;

    const route = await this.commands.run('/sbin/route', ['-n', 'get', 'default'], this.commandTimeoutMs);
    if (!route) return null;
    const gateway = this.routeValue(route, 'gateway');
    const interfaceName = this.routeValue(route, 'interface');
    if (!gateway || !interfaceName) return null;

    const arp = await this.commands.run('/usr/sbin/arp', ['-n', gateway], this.commandTimeoutMs);
    const gatewayMac = this.macAddress(arp);
    const subnet = this.interfaceSubnet(interfaceName, this.interfaces.list());
    if (!gatewayMac || !subnet) return null;

    const displayName = await this.wifiName(interfaceName);
    return {
      key: `${gatewayMac}|${subnet}`,
      gatewayMac,
      subnet,
      displayName,
    };
  }

  private routeValue(output: string, field: 'gateway' | 'interface'): string | null {
    const match = output.match(new RegExp(`^\\s*${field}:\\s*(\\S+)\\s*$`, 'im'));
    return match?.[1] ?? null;
  }

  private macAddress(output: string | null): string | null {
    const match = output?.match(/\b([0-9a-f]{2}(?::[0-9a-f]{2}){5})\b/i);
    return match?.[1]?.toLowerCase() ?? null;
  }

  private interfaceSubnet(interfaceName: string, interfaces: NetworkInterfaces): string | null {
    const addresses = interfaces[interfaceName] ?? [];
    const ipv4 = addresses.find((address) => {
      const family = String(address.family);
      return (family === 'IPv4' || family === '4') && !address.internal && !!address.netmask;
    });
    if (!ipv4?.netmask) return null;

    const ip = this.ipv4Number(ipv4.address);
    const mask = this.ipv4Number(ipv4.netmask);
    if (ip === null || mask === null) return null;

    let prefix = 0;
    let sawZero = false;
    for (let bit = 31; bit >= 0; bit -= 1) {
      const set = ((mask >>> bit) & 1) === 1;
      if (set && sawZero) return null;
      if (set) prefix += 1;
      else sawZero = true;
    }

    const network = (ip & mask) >>> 0;
    return `${this.ipv4Text(network)}/${prefix}`;
  }

  private ipv4Number(value: string): number | null {
    const pieces = value.split('.');
    if (pieces.length !== 4) return null;
    const octets = pieces.map((piece) => Number(piece));
    if (octets.some((piece) => !Number.isInteger(piece) || piece < 0 || piece > 255)) return null;
    return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  }

  private ipv4Text(value: number): string {
    return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
  }

  private async wifiName(interfaceName: string): Promise<string | null> {
    const [summary, airport] = await Promise.all([
      this.commands.run('/usr/sbin/ipconfig', ['getsummary', interfaceName], 700),
      this.commands.run('/usr/sbin/networksetup', ['-getairportnetwork', interfaceName], 700),
    ]);
    const summaryName = this.matchDisplayName(summary, /(?:^|\n)\s*SSID\s*:\s*(.+?)\s*$/im);
    const airportName = this.matchDisplayName(airport, /Current Wi-Fi Network:\s*(.+?)\s*$/im);
    return summaryName ?? airportName;
  }

  private matchDisplayName(output: string | null, expression: RegExp): string | null {
    const candidate = output?.match(expression)?.[1]?.trim();
    if (!candidate || /^(?:not associated|none|unknown)$/i.test(candidate)) return null;
    return candidate;
  }
}
