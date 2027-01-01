// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import SheetCalendarView from './calendar/SheetCalendarView.vue';
import SheetFormView from './form/SheetFormView.vue';
import SheetTimelineView from './timeline/SheetTimelineView.vue';

import type { SheetViewRegistry } from './SheetViewRegistry';

/** Registers the three date and entry views at the editor's existing registry seam. */
export class SheetCalendarTimelineFormRegistrar {
  register(registry:SheetViewRegistry):void {
    registry.register('calendar', SheetCalendarView);
    registry.register('timeline', SheetTimelineView);
    registry.register('form', SheetFormView);
  }
}
