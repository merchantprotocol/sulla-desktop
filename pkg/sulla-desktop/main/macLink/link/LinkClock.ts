// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface LinkClock {
  now(): number;
  random(): number;
  setTimeout(callback: () => void, milliseconds: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

export class SystemLinkClock implements LinkClock {
  now(): number { return Date.now() }
  random(): number { return Math.random() }
  setTimeout(callback: () => void, milliseconds: number): unknown { return setTimeout(callback, milliseconds) }
  clearTimeout(handle: unknown): void { clearTimeout(handle as ReturnType<typeof setTimeout>) }
  setInterval(callback: () => void, milliseconds: number): unknown { return setInterval(callback, milliseconds) }
  clearInterval(handle: unknown): void { clearInterval(handle as ReturnType<typeof setInterval>) }
}
