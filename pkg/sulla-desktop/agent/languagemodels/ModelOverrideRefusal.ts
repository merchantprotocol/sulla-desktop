// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Explains why an explicit provider/model override was refused, without ever substituting another model. */
export class ModelOverrideRefusal extends Error {
  constructor(requested: { provider: string; model: string }, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const detail = reason.includes('is unavailable in the validated catalog') ? 'it is not in the model catalog' : reason;
    const guidance = reason.includes('requires client') ? " Update the selected provider's CLI in Preferences → AI Models." : '';
    super(`Requested model ${ requested.provider }/${ requested.model } can't run: ${ detail }.${ guidance } Refusing to run a different model.`);
    this.name = 'ModelOverrideRefusal';
  }
}
