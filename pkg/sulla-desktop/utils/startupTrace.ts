// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Phase tracing for startup stalls. `traceAsync` logs begin/end with duration,
 * so a hung phase shows as a `begin` line with no matching `end`.
 */
export function traceEvent(message: string): void {
  console.log(`[FilesTrace] ${ message }`);
}

export async function traceAsync<T>(label: string, work: () => Promise<T>): Promise<T> {
  const since = Date.now();

  console.log(`[FilesTrace] begin ${ label }`);
  try {
    const value = await work();

    console.log(`[FilesTrace] end ${ label } (${ Date.now() - since } ms)`);

    return value;
  } catch (error) {
    console.warn(`[FilesTrace] FAILED ${ label } after ${ Date.now() - since } ms: ${ error instanceof Error ? error.message : String(error) }`);
    throw error;
  }
}
