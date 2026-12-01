// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VaultPopup } from './app/VaultPopup.js';

const popup = new VaultPopup({ document, fetch: (...args) => fetch(...args), location, history });
popup.attach();
addEventListener('pagehide', () => popup.forget());
popup.start().catch(error => popup.showFatal(error));
