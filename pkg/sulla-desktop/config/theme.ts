// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Theme used whenever persisted settings are unavailable. */
export const DEFAULT_THEME_ID = 'noir-dark' as const;

/** Window canvas before the app stylesheet and persisted theme can paint. */
export const STARTUP_BACKGROUND = '#0d1117';
/**
 * Native background of chat tab views. Visually the same near-black as STARTUP_BACKGROUND,
 * but no theme paints it, so the on-screen probe can tell "no renderer frame presented"
 * from a correctly painted dark theme (protocol-dark's page is #0d1117).
 */
export const CHAT_VIEW_NATIVE_BACKGROUND = '#0a0e14';
