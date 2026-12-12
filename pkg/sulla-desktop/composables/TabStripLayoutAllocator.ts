// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type TabGroupPresentation = 'expanded' | 'compact' | 'folded';
export type TabSizeMode = 'full' | 'capped' | 'icon' | 'pinned' | 'overflow';

export interface TabStripLayoutTab {
  id:            string;
  titleWidth:    number;
  isActive:      boolean;
  pinned:        boolean;
  closeable:     boolean;
  busy:          boolean;
  /** Last active / accessed timestamp (ms). Smaller = older. Falls back to tab order. */
  lastActiveAt?: number;
  groupId?:      string;
}

export interface TabStripLayoutGroup {
  id:          string;
  tabs:        readonly { id: string }[];
  /** Approximate user-group header and padding width. */
  baseWidth:   number;
  /** Width of the manually collapsed group header. */
  foldedWidth: number;
  folded?:     boolean;
}

export interface TabGroupLayoutResult {
  id:            string;
  presentation:  TabGroupPresentation;
  visibleTabIds: string[];
  overflowCount: number;
  /** True when every tab in this group was moved to right-edge strip overflow. */
  hidden?:       boolean;
}

export interface TabAllocatedLayout {
  width:         number;
  naturalWidth:  number;
  mode:          TabSizeMode;
  isOverflowing: boolean;
}

export interface TabStripHysteresisState {
  compactGroupIds: readonly string[];
  iconTabIds:      readonly string[];
}

export interface TabStripLayoutInput {
  tabs:                 readonly TabStripLayoutTab[];
  groups:               readonly TabStripLayoutGroup[];
  availableWidth:       number;
  hysteresis?:          TabStripHysteresisState;
  hysteresisPx?:        number;
  lockedWidths?:        ReadonlyMap<string, number>;
  renamingTabId?:       string;
  sectionGap?:          number;
  tabGap?:              number;
  stripPaddingRight?:   number;
  pinnedWidth?:         number;
  pinnedBoundaryGap?:   number;
  iconTabWidth?:        number;
  inactiveMinWidth?:    number;
  inactiveMaxWidth?:    number;
  activePreferredMin?:  number;
  activeHardMin?:       number;
  activeMaxWidth?:      number;
  readableFloor?:       number;
  compactIconWidth?:    number;
  groupOverflowWidth?:  number;
  maxCompactIcons?:     number;
  stripOverflowWidth?:  number;
  inactiveChromeWidth?: number;
  activeChromeWidth?:   number;
}

export interface TabStripLayoutResult {
  tabs:           ReadonlyMap<string, TabAllocatedLayout>;
  groups:         TabGroupLayoutResult[];
  overflowTabIds: string[];
  hysteresis:     TabStripHysteresisState;
  lockRejected?:  boolean;
}

interface TabSizingMetrics {
  tab:          TabStripLayoutTab;
  orderIndex:   number;
  naturalWidth: number;
  desiredWidth: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Compare two tabs oldest-first for icon-collapse ordering.
 * Tabs without a recorded `lastActiveAt` are kept strictly separate from tabs with epoch timestamps
 * so small `orderIndex` values are never compared directly against epoch milliseconds.
 */
function compareRecencyOldestFirst(left: TabSizingMetrics, right: TabSizingMetrics): number {
  const leftHasTs = typeof left.tab.lastActiveAt === 'number' && Number.isFinite(left.tab.lastActiveAt);
  const rightHasTs = typeof right.tab.lastActiveAt === 'number' && Number.isFinite(right.tab.lastActiveAt);

  if (leftHasTs !== rightHasTs) return leftHasTs ? 1 : -1;
  if (leftHasTs && rightHasTs && left.tab.lastActiveAt! !== right.tab.lastActiveAt!) {
    return left.tab.lastActiveAt! - right.tab.lastActiveAt!;
  }
  return left.orderIndex - right.orderIndex;
}

/**
 * Pure Option B tab-strip layout allocator:
 * 1. Content-sized tabs (inactive 72-260px, active up to 420px, pinned 40px).
 * 2. Water-leveling widest inactive titles down to the 112px readable floor first.
 * 3. Compacting non-active user groups (active group never compacts) with ~24px hysteresis.
 * 4. Collapsing oldest idle ungrouped tabs to 40px icons with ~24px hysteresis.
 * 5. Moving extreme excess into right-edge +N strip overflow (never overflowing the active tab).
 */
export class TabStripLayoutAllocator {
  constructor(private readonly input: TabStripLayoutInput) {}

  allocate(): TabStripLayoutResult {
    const {
      tabs,
      groups,
      availableWidth,
      hysteresis,
      hysteresisPx = 24,
      lockedWidths,
      renamingTabId,
      sectionGap = 8,
      tabGap = 2,
      stripPaddingRight = 8,
      pinnedWidth = 40,
      pinnedBoundaryGap = 12,
      iconTabWidth = 40,
      inactiveMinWidth = 72,
      inactiveMaxWidth = 260,
      activePreferredMin = 200,
      activeHardMin = 120,
      activeMaxWidth = 420,
      readableFloor = 112,
      compactIconWidth = 24,
      groupOverflowWidth = 22,
      maxCompactIcons = 3,
      stripOverflowWidth = 38,
      inactiveChromeWidth = 48,
      activeChromeWidth = 76,
    } = this.input;

    const metricsById = new Map<string, TabSizingMetrics>();
    const groupById = new Map(groups.map(group => [group.id, group]));
    const activeTabId = tabs.find(tab => tab.isActive)?.id;
    const activeGroupId = activeTabId ? tabs.find(tab => tab.id === activeTabId && !tab.pinned)?.groupId : undefined;
    const isRenamingTab = (id: string): boolean => Boolean(renamingTabId) && id === renamingTabId;
    const isProtectedTab = (tab: TabStripLayoutTab): boolean => tab.isActive || isRenamingTab(tab.id);

    tabs.forEach((tab, orderIndex) => {
      const renaming = isRenamingTab(tab.id);

      if (tab.pinned && !renaming) {
        metricsById.set(tab.id, { tab, orderIndex, naturalWidth: pinnedWidth, desiredWidth: pinnedWidth });
        return;
      }
      const chrome = tab.isActive && tab.closeable ? activeChromeWidth : inactiveChromeWidth + (tab.isActive ? 2 : 0);
      const rawNaturalWidth = Math.ceil(Math.max(0, tab.titleWidth) + chrome);
      const naturalWidth = renaming ? Math.max(activePreferredMin, rawNaturalWidth) : rawNaturalWidth;
      const desiredWidth = renaming
        ? clamp(naturalWidth, activePreferredMin, activeMaxWidth)
        : tab.isActive
          ? clamp(naturalWidth, inactiveMinWidth, activeMaxWidth)
          : clamp(naturalWidth, inactiveMinWidth, inactiveMaxWidth);

      metricsById.set(tab.id, { tab, orderIndex, naturalWidth, desiredWidth });
    });

    const hasFinitePositiveBudget = Number.isFinite(availableWidth) && availableWidth > 0;
    const budget = Number.isFinite(availableWidth) ? Math.max(0, availableWidth - stripPaddingRight) : Number.POSITIVE_INFINITY;
    const tabGaps = (count: number) => Math.max(0, count - 1) * tabGap;

    const compactGroupWidth = (group: TabStripLayoutGroup, visible: number): number => {
      const overflow = Math.max(0, group.tabs.length - visible);

      return group.baseWidth +
        visible * compactIconWidth +
        (overflow > 0 ? groupOverflowWidth : 0) +
        tabGaps(visible + (overflow > 0 ? 1 : 0));
    };

    const pinnedTabs = tabs.filter(tab => tab.pinned);
    const ungroupedTabs = tabs.filter(tab => !tab.pinned && !tab.groupId);

    const groupContainsActive = (group: TabStripLayoutGroup): boolean =>
      group.id === activeGroupId || group.tabs.some(item => item.id === activeTabId);
    const groupContainsProtected = (group: TabStripLayoutGroup): boolean =>
      groupContainsActive(group) || (Boolean(renamingTabId) && group.tabs.some(item => item.id === renamingTabId));

    const compactIds = new Set<string>();
    const compactVisibleCounts = new Map<string, number>();
    const iconIds = new Set<string>();
    const overflowIds = new Set<string>();

    // Helper: compute fixed overhead & readable tabs for the current compact/icon/overflow sets.
    const measureState = (
      candidateCompactIds: ReadonlySet<string>,
      candidateVisibleCounts: ReadonlyMap<string, number>,
      candidateIconIds: ReadonlySet<string>,
      candidateOverflowIds: ReadonlySet<string>,
    ) => {
      const visiblePinned = pinnedTabs.filter(tab => !candidateOverflowIds.has(tab.id));
      const visibleUngrouped = ungroupedTabs.filter(tab => !candidateOverflowIds.has(tab.id));
      const visibleGroups = groups.filter(group =>
        group.tabs.some(item => !candidateOverflowIds.has(item.id)),
      );
      let sectionCount = 0;

      if (visiblePinned.length > 0) sectionCount += 1;
      if (visibleUngrouped.length > 0) sectionCount += 1;
      sectionCount += visibleGroups.length;

      let fixedWidth = Math.max(0, sectionCount - 1) * sectionGap;

      if (candidateOverflowIds.size > 0) fixedWidth += stripOverflowWidth;
      const readableTabs: TabSizingMetrics[] = [];

      if (visiblePinned.length > 0) {
        fixedWidth += tabGaps(visiblePinned.length);
        for (const tab of visiblePinned) {
          if (isRenamingTab(tab.id)) {
            readableTabs.push(metricsById.get(tab.id)!);
          } else {
            fixedWidth += pinnedWidth;
          }
        }
        if (visibleUngrouped.length > 0 || visibleGroups.length > 0) fixedWidth += pinnedBoundaryGap;
      }

      if (visibleUngrouped.length > 0) {
        fixedWidth += tabGaps(visibleUngrouped.length);
        for (const tab of visibleUngrouped) {
          if (candidateIconIds.has(tab.id) && !isRenamingTab(tab.id)) {
            fixedWidth += iconTabWidth;
          } else {
            readableTabs.push(metricsById.get(tab.id)!);
          }
        }
      }

      for (const group of visibleGroups) {
        const hasRenaming = Boolean(renamingTabId) && group.tabs.some(item => item.id === renamingTabId);

        if (group.folded && !hasRenaming) {
          fixedWidth += group.foldedWidth;
          continue;
        }
        if (candidateCompactIds.has(group.id) && !hasRenaming) {
          const visible = candidateVisibleCounts.get(group.id) ?? Math.min(group.tabs.length, maxCompactIcons);

          fixedWidth += compactGroupWidth(group, visible);
          continue;
        }
        const memberTabs = group.tabs
          .map(item => metricsById.get(item.id))
          .filter((item): item is TabSizingMetrics => Boolean(item) && !candidateOverflowIds.has(item!.tab.id));

        fixedWidth += group.baseWidth + tabGaps(memberTabs.length);
        for (const member of memberTabs) {
          if (candidateIconIds.has(member.tab.id) && !isRenamingTab(member.tab.id)) {
            fixedWidth += iconTabWidth;
          } else {
            readableTabs.push(member);
          }
        }
      }

      return { fixedWidth, readableTabs };
    };

    const floorSum = (
      readableTabs: readonly TabSizingMetrics[],
      inactiveFloorPx: number,
      activeFloorPx: number,
    ): number => readableTabs.reduce((total, item) => {
      if (isRenamingTab(item.tab.id)) {
        return total + Math.min(item.desiredWidth, activePreferredMin);
      }
      const floor = item.tab.isActive
        ? Math.min(item.desiredWidth, activeFloorPx)
        : Math.min(item.desiredWidth, inactiveFloorPx);

      return total + floor;
    }, 0);

    const fitsAtReadableFloor = (
      candidateCompactIds: ReadonlySet<string>,
      candidateVisibleCounts: ReadonlyMap<string, number>,
      candidateIconIds: ReadonlySet<string>,
      candidateOverflowIds: ReadonlySet<string>,
      targetBudget: number,
      inactiveFloorPx = readableFloor,
      activeFloorPx = activePreferredMin,
    ): boolean => {
      const { fixedWidth, readableTabs } = measureState(
        candidateCompactIds,
        candidateVisibleCounts,
        candidateIconIds,
        candidateOverflowIds,
      );

      return fixedWidth + floorSum(readableTabs, inactiveFloorPx, activeFloorPx) <= targetBudget;
    };

    let lockRejected = false;

    // Rapid-close width lock: if locked widths are supplied and fit within the budget, preserve them.
    // Drop the lock while inline-renaming or when the active tab would remain collapsed below activeHardMin.
    if (lockedWidths && lockedWidths.size > 0 && hasFinitePositiveBudget && !renamingTabId) {
      const lockedTotal = this.measureLockedTotal(
        tabs,
        groups,
        metricsById,
        lockedWidths,
        sectionGap,
        tabGap,
        pinnedWidth,
        pinnedBoundaryGap,
        iconTabWidth,
        activeHardMin,
        compactIconWidth,
        groupOverflowWidth,
        maxCompactIcons,
        groupContainsProtected,
        hysteresis,
      );

      if (lockedTotal !== null && lockedTotal.totalWidth <= budget) {
        return {
          tabs:           lockedTotal.tabLayouts,
          groups:         lockedTotal.groupLayouts,
          overflowTabIds: [],
          hysteresis:     lockedTotal.hysteresis,
          lockRejected:   false,
        };
      }
      lockRejected = true;
    } else if (lockedWidths && lockedWidths.size > 0 && hasFinitePositiveBudget && renamingTabId) {
      lockRejected = true;
    }

    // Seed hysteresis from previous pass (never compacting active/renaming group or iconifying active/renaming/busy/grouped/pinned tabs).
    const prevCompact = (hysteresis?.compactGroupIds ?? []).filter(groupId => {
      const group = groupById.get(groupId);

      return Boolean(group && !group.folded && group.tabs.length > 0 && !groupContainsProtected(group));
    });
    const prevIcons = (hysteresis?.iconTabIds ?? []).filter(tabId => {
      const metrics = metricsById.get(tabId);

      return Boolean(metrics && !metrics.tab.pinned && !metrics.tab.groupId && !isProtectedTab(metrics.tab) && !metrics.tab.busy);
    });

    for (const groupId of prevCompact) {
      const group = groupById.get(groupId)!;

      compactIds.add(groupId);
      compactVisibleCounts.set(groupId, Math.min(group.tabs.length, maxCompactIcons));
    }
    for (const tabId of prevIcons) iconIds.add(tabId);

    // Hysteresis release: only re-expand previously iconified tabs / compacted groups once there is >= hysteresisPx headroom.
    const expandBudget = Number.isFinite(budget) ? budget - hysteresisPx : Number.POSITIVE_INFINITY;

    if (iconIds.size > 0) {
      const releaseOrder = [...iconIds]
        .map(id => metricsById.get(id)!)
        .sort((left, right) => -compareRecencyOldestFirst(left, right));

      for (const candidate of releaseOrder) {
        const trial = new Set(iconIds);

        trial.delete(candidate.tab.id);
        if (fitsAtReadableFloor(compactIds, compactVisibleCounts, trial, overflowIds, expandBudget)) {
          iconIds.delete(candidate.tab.id);
        } else {
          break;
        }
      }
    }

    if (iconIds.size === 0 && compactIds.size > 0) {
      const releaseGroups = [...compactIds]
        .map(id => groupById.get(id)!)
        .sort((left, right) => {
          const savingsLeft = left.tabs.length * readableFloor - compactGroupWidth(left, Math.min(left.tabs.length, maxCompactIcons));
          const savingsRight = right.tabs.length * readableFloor - compactGroupWidth(right, Math.min(right.tabs.length, maxCompactIcons));

          return savingsLeft - savingsRight;
        });

      for (const group of releaseGroups) {
        const trial = new Set(compactIds);

        trial.delete(group.id);
        if (fitsAtReadableFloor(trial, compactVisibleCounts, iconIds, overflowIds, expandBudget)) {
          compactIds.delete(group.id);
          compactVisibleCounts.delete(group.id);
        } else {
          break;
        }
      }
    }

    // Step 2: Compact non-active/non-renaming user-defined groups if over budget at readable floors.
    const compactableGroups = groups
      .filter(group => !group.folded && group.tabs.length > 0 && !groupContainsProtected(group))
      .sort((left, right) => {
        const leftExpanded = left.baseWidth + left.tabs.length * readableFloor + tabGaps(left.tabs.length);
        const rightExpanded = right.baseWidth + right.tabs.length * readableFloor + tabGaps(right.tabs.length);
        const leftSavings = leftExpanded - compactGroupWidth(left, Math.min(left.tabs.length, maxCompactIcons));
        const rightSavings = rightExpanded - compactGroupWidth(right, Math.min(right.tabs.length, maxCompactIcons));

        return rightSavings - leftSavings;
      });

    if (!fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget)) {
      for (const group of compactableGroups) {
        if (!compactIds.has(group.id)) {
          compactIds.add(group.id);
          compactVisibleCounts.set(group.id, Math.min(group.tabs.length, maxCompactIcons));
          if (fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget)) break;
        }
      }
    }

    // If still over budget, trim visible compact icons inside compacted non-active groups (3 -> 2 -> 1 -> 0).
    while (!fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget)) {
      const reducible = compactableGroups.find(group => compactIds.has(group.id) && (compactVisibleCounts.get(group.id) ?? 0) > 0);

      if (!reducible) break;
      compactVisibleCounts.set(reducible.id, (compactVisibleCounts.get(reducible.id) ?? 0) - 1);
    }

    // Step 3: Collapse oldest idle ungrouped tabs one-by-one to 40px icons.
    if (!fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget)) {
      const idleCandidates = ungroupedTabs
        .filter(tab => !isProtectedTab(tab) && !tab.busy && !iconIds.has(tab.id))
        .map(tab => metricsById.get(tab.id)!)
        .sort(compareRecencyOldestFirst);

      for (const candidate of idleCandidates) {
        iconIds.add(candidate.tab.id);
        if (fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget)) break;
      }
    }

    // Step 3b: If still tight after all idle ungrouped tabs are 40px icons, allow readable floor -> inactiveMinWidth
    // and activePreferredMin -> activeHardMin before collapsing busy/active-group tabs to icons.
    if (!fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget, inactiveMinWidth, activeHardMin)) {
      const remainingCollapseCandidates = tabs
        .filter(tab => !tab.pinned && !isProtectedTab(tab) && !iconIds.has(tab.id))
        .filter(tab => !tab.groupId || (!compactIds.has(tab.groupId) && !groupById.get(tab.groupId)?.folded))
        .map(tab => metricsById.get(tab.id)!)
        .sort((left, right) => {
          // Prefer collapsing ungrouped before active-group tabs, then oldest first.
          const leftGroupRank = left.tab.groupId ? 1 : 0;
          const rightGroupRank = right.tab.groupId ? 1 : 0;

          if (leftGroupRank !== rightGroupRank) return leftGroupRank - rightGroupRank;
          return compareRecencyOldestFirst(left, right);
        });

      for (const candidate of remainingCollapseCandidates) {
        iconIds.add(candidate.tab.id);
        if (fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget, inactiveMinWidth, activeHardMin)) break;
      }
    }

    // Step 4: Extreme overflow -> right-edge +N button (only when container has a real positive width).
    if (hasFinitePositiveBudget && !fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget, inactiveMinWidth, activeHardMin)) {
      const overflowCandidates = tabs
        .filter(tab => !isProtectedTab(tab))
        .filter(tab => !tab.groupId || (!compactIds.has(tab.groupId) && !groupById.get(tab.groupId)?.folded))
        .map(tab => metricsById.get(tab.id)!)
        .sort((left, right) => {
          // Priority: idle ungrouped -> busy ungrouped -> active-group inactive -> pinned.
          const rank = (item: TabSizingMetrics): number => {
            if (item.tab.pinned) return 3;
            if (item.tab.groupId) return 2;
            if (item.tab.busy) return 1;
            return 0;
          };
          const rankDiff = rank(left) - rank(right);

          if (rankDiff !== 0) return rankDiff;
          // Prefer overflowing oldest idle / rightmost excess tabs first.
          if (left.tab.lastActiveAt !== undefined && right.tab.lastActiveAt !== undefined && left.tab.lastActiveAt !== right.tab.lastActiveAt) {
            return left.tab.lastActiveAt - right.tab.lastActiveAt;
          }
          return right.orderIndex - left.orderIndex;
        });

      for (const candidate of overflowCandidates) {
        overflowIds.add(candidate.tab.id);
        if (fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget, inactiveMinWidth, activeHardMin)) break;
      }

      // If still over budget (e.g., many long-named groups in a narrow bar), move whole non-active
      // compact/folded groups into strip overflow so group headers never clip off-screen.
      if (!fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget, inactiveMinWidth, activeHardMin)) {
        const overflowableGroups = [...groups]
          .reverse()
          .filter(group => !groupContainsProtected(group) && group.tabs.some(item => !overflowIds.has(item.id)));

        for (const group of overflowableGroups) {
          for (const item of group.tabs) overflowIds.add(item.id);
          compactIds.delete(group.id);
          compactVisibleCounts.delete(group.id);
          if (fitsAtReadableFloor(compactIds, compactVisibleCounts, iconIds, overflowIds, budget, inactiveMinWidth, activeHardMin)) break;
        }
      }
    }

    // Step 1 (Water-leveling distribution): allocate final widths to all remaining readable tabs.
    const { fixedWidth, readableTabs } = measureState(compactIds, compactVisibleCounts, iconIds, overflowIds);
    const readableBudget = Number.isFinite(budget) ? Math.max(0, budget - fixedWidth) : Number.POSITIVE_INFINITY;
    const allocatedWidths = this.waterLevelWidths(
      readableTabs,
      readableBudget,
      readableFloor,
      inactiveMinWidth,
      activePreferredMin,
      activeHardMin,
      renamingTabId,
    );

    const tabLayouts = new Map<string, TabAllocatedLayout>();

    for (const tab of tabs) {
      const metrics = metricsById.get(tab.id)!;
      const renaming = isRenamingTab(tab.id);

      if (overflowIds.has(tab.id)) {
        tabLayouts.set(tab.id, {
          width:         0,
          naturalWidth:  metrics.naturalWidth,
          mode:          'overflow',
          isOverflowing: false,
        });
        continue;
      }

      if (tab.pinned && !renaming) {
        tabLayouts.set(tab.id, {
          width:         pinnedWidth,
          naturalWidth:  pinnedWidth,
          mode:          'pinned',
          isOverflowing: false,
        });
        continue;
      }

      if (tab.groupId && !renaming && (groupById.get(tab.groupId)?.folded || compactIds.has(tab.groupId))) {
        tabLayouts.set(tab.id, {
          width:         compactIconWidth,
          naturalWidth:  metrics.naturalWidth,
          mode:          'icon',
          isOverflowing: false,
        });
        continue;
      }

      if (iconIds.has(tab.id) && !renaming) {
        tabLayouts.set(tab.id, {
          width:         iconTabWidth,
          naturalWidth:  metrics.naturalWidth,
          mode:          'icon',
          isOverflowing: false,
        });
        continue;
      }

      const width = allocatedWidths.get(tab.id) ?? metrics.desiredWidth;
      const isOverflowing = width < metrics.naturalWidth;
      const mode: TabSizeMode = width < metrics.desiredWidth ? 'capped' : 'full';

      tabLayouts.set(tab.id, {
        width,
        naturalWidth: metrics.naturalWidth,
        mode,
        isOverflowing,
      });
    }

    const groupLayouts: TabGroupLayoutResult[] = groups.map(group => {
      if (group.tabs.length > 0 && group.tabs.every(item => overflowIds.has(item.id))) {
        return {
          id:            group.id,
          presentation:  group.folded ? 'folded' : 'compact',
          visibleTabIds: [],
          overflowCount: 0,
          hidden:        true,
        };
      }
      const hasRenaming = Boolean(renamingTabId) && group.tabs.some(item => item.id === renamingTabId);

      if (group.folded && !hasRenaming) {
        return { id: group.id, presentation: 'folded', visibleTabIds: [], overflowCount: 0 };
      }
      if (!compactIds.has(group.id) || hasRenaming) {
        const visibleIds = group.tabs.map(item => item.id).filter(id => !overflowIds.has(id));

        return {
          id:            group.id,
          presentation:  'expanded',
          visibleTabIds: visibleIds,
          overflowCount: group.tabs.length - visibleIds.length,
        };
      }
      const visible = compactVisibleCounts.get(group.id) ?? Math.min(group.tabs.length, maxCompactIcons);

      return {
        id:            group.id,
        presentation:  'compact',
        visibleTabIds: group.tabs.slice(0, visible).map(item => item.id),
        overflowCount: group.tabs.length - visible,
      };
    });

    const overflowTabIds = tabs.filter(tab => overflowIds.has(tab.id)).map(tab => tab.id);
    const nextHysteresis: TabStripHysteresisState = {
      compactGroupIds: groups.filter(group => compactIds.has(group.id)).map(group => group.id),
      iconTabIds:      tabs.filter(tab => iconIds.has(tab.id) && !overflowIds.has(tab.id) && !tab.groupId && !tab.busy && !isProtectedTab(tab)).map(tab => tab.id),
    };

    return {
      tabs: tabLayouts,
      groups: groupLayouts,
      overflowTabIds,
      hysteresis: nextHysteresis,
      lockRejected,
    };
  }

  /**
   * Water-level widest inactive titles first down to `readableFloor`, then shrink the active tab down
   * to `activePreferredMin`, and only if still over budget tighten inactive -> `inactiveMinWidth`
   * and active -> `activeHardMin`.
   */
  private waterLevelWidths(
    readableTabs: readonly TabSizingMetrics[],
    budget: number,
    readableFloor: number,
    inactiveMinWidth: number,
    activePreferredMin: number,
    activeHardMin: number,
    renamingTabId?: string,
  ): Map<string, number> {
    const result = new Map<string, number>();

    if (readableTabs.length === 0) return result;
    const totalDesired = readableTabs.reduce((sum, item) => sum + item.desiredWidth, 0);

    if (!Number.isFinite(budget) || totalDesired <= budget) {
      for (const item of readableTabs) result.set(item.tab.id, item.desiredWidth);
      return result;
    }

    // Guarantee an inline-renaming tab at least activePreferredMin (clamped only if total budget is smaller).
    const renamingItem = renamingTabId ? readableTabs.find(item => item.tab.id === renamingTabId) : undefined;
    let remainingTabs = readableTabs;
    let remainingBudget = budget;

    if (renamingItem) {
      const othersMinSum = readableTabs
        .filter(item => item !== renamingItem)
        .reduce((sum, item) => sum + Math.min(item.desiredWidth, item.tab.isActive ? activeHardMin : inactiveMinWidth), 0);
      const renamingFloor = Math.min(renamingItem.desiredWidth, Math.min(activePreferredMin, Math.max(0, Math.floor(budget))));
      const renamingWidth = clamp(Math.floor(budget - othersMinSum), renamingFloor, renamingItem.desiredWidth);

      result.set(renamingItem.tab.id, renamingWidth);
      remainingTabs = readableTabs.filter(item => item !== renamingItem);
      remainingBudget = Math.max(0, budget - renamingWidth);
      if (remainingTabs.length === 0) return result;
    }

    const activeItem = remainingTabs.find(item => item.tab.isActive);
    const inactiveItems = remainingTabs.filter(item => !item.tab.isActive);
    const inactiveFloorSum = inactiveItems.reduce((sum, item) => sum + Math.min(item.desiredWidth, readableFloor), 0);
    const activeDesired = activeItem?.desiredWidth ?? 0;
    const activePreferredFloor = activeItem ? Math.min(activeItem.desiredWidth, activePreferredMin) : 0;
    const activeHardFloor = activeItem ? Math.min(activeItem.desiredWidth, activeHardMin) : 0;

    // Case 1: Active stays at full desired width while inactive titles water-level down to readableFloor.
    if (activeDesired + inactiveFloorSum <= remainingBudget) {
      if (activeItem) result.set(activeItem.tab.id, activeDesired);
      this.applyWaterLevel(inactiveItems, remainingBudget - activeDesired, readableFloor, result);
      return result;
    }

    // Case 2: Inactive titles sit at readableFloor while active shrinks cleanly between desired and activePreferredMin.
    if (activePreferredFloor + inactiveFloorSum <= remainingBudget) {
      if (activeItem) {
        const activeWidth = clamp(Math.floor(remainingBudget - inactiveFloorSum), activePreferredFloor, activeDesired);

        result.set(activeItem.tab.id, activeWidth);
      }
      this.applyWaterLevel(inactiveItems, Math.max(inactiveFloorSum, remainingBudget - (activeItem ? result.get(activeItem.tab.id)! : 0)), readableFloor, result);
      return result;
    }

    // Case 3: Tight window (all idle already icons) — shrink inactive down to inactiveMinWidth and active down to activeHardMin.
    const inactiveHardFloorSum = inactiveItems.reduce((sum, item) => sum + Math.min(item.desiredWidth, inactiveMinWidth), 0);

    if (activeItem) {
      const remainingForActive = remainingBudget - inactiveHardFloorSum;
      const activeWidth = clamp(Math.floor(remainingForActive), activeHardFloor, activePreferredFloor);

      result.set(activeItem.tab.id, activeWidth);
      this.applyWaterLevel(inactiveItems, Math.max(0, remainingBudget - activeWidth), inactiveMinWidth, result);
    } else {
      this.applyWaterLevel(inactiveItems, Math.max(0, remainingBudget), inactiveMinWidth, result);
    }

    return result;
  }

  /**
   * Exact O(n log n) water-leveling: tabs with desired <= level keep their full width;
   * tabs with desired > level are capped uniformly to `level` (never below `floor`).
   */
  private applyWaterLevel(
    items: readonly TabSizingMetrics[],
    budget: number,
    floor: number,
    target: Map<string, number>,
  ): void {
    if (items.length === 0) return;
    const floors = new Map(items.map(item => [item.tab.id, Math.min(item.desiredWidth, floor)]));
    const totalFloor = items.reduce((sum, item) => sum + floors.get(item.tab.id)!, 0);

    if (budget <= totalFloor) {
      for (const item of items) target.set(item.tab.id, floors.get(item.tab.id)!);
      return;
    }

    const totalDesired = items.reduce((sum, item) => sum + item.desiredWidth, 0);

    if (budget >= totalDesired) {
      for (const item of items) target.set(item.tab.id, item.desiredWidth);
      return;
    }

    const sorted = [...items].sort((left, right) => left.desiredWidth - right.desiredWidth);
    let remainingBudget = budget;
    let level = floor;
    let cappedStart = sorted.length;

    for (let i = 0; i < sorted.length; i++) {
      const remainingCount = sorted.length - i;
      const candidate = sorted[i];

      if (candidate.desiredWidth * remainingCount <= remainingBudget) {
        target.set(candidate.tab.id, candidate.desiredWidth);
        remainingBudget -= candidate.desiredWidth;
      } else {
        level = Math.max(floor, Math.floor(remainingBudget / remainingCount));
        cappedStart = i;
        break;
      }
    }

    if (cappedStart < sorted.length) {
      const capped = sorted.slice(cappedStart);
      let leftover = Math.max(0, remainingBudget - level * capped.length);

      // Distribute sub-pixel remainder evenly across capped tabs in original strip order.
      const cappedInOrder = [...capped].sort((left, right) => left.orderIndex - right.orderIndex);

      for (const item of cappedInOrder) {
        const bonus = leftover > 0 && level + 1 <= item.desiredWidth ? 1 : 0;

        if (bonus) leftover -= 1;
        target.set(item.tab.id, Math.min(item.desiredWidth, level + bonus));
      }
    }
  }

  private measureLockedTotal(
    tabs: readonly TabStripLayoutTab[],
    groups: readonly TabStripLayoutGroup[],
    metricsById: ReadonlyMap<string, TabSizingMetrics>,
    lockedWidths: ReadonlyMap<string, number>,
    sectionGap: number,
    tabGap: number,
    pinnedWidth: number,
    pinnedBoundaryGap: number,
    iconTabWidth: number,
    activeHardMin: number,
    compactIconWidth: number,
    groupOverflowWidth: number,
    maxCompactIcons: number,
    groupContainsActive: (group: TabStripLayoutGroup) => boolean,
    hysteresis?: TabStripHysteresisState,
  ): {
    totalWidth:   number;
    tabLayouts:   Map<string, TabAllocatedLayout>;
    groupLayouts: TabGroupLayoutResult[];
    hysteresis:   TabStripHysteresisState;
  } | null {
    const pinnedTabs = tabs.filter(tab => tab.pinned);
    const ungroupedTabs = tabs.filter(tab => !tab.pinned && !tab.groupId);
    const visibleGroups = groups.filter(group => group.tabs.length > 0);
    const compactIds = new Set(
      (hysteresis?.compactGroupIds ?? []).filter(id => {
        const group = groups.find(candidate => candidate.id === id);

        return Boolean(group && !group.folded && group.tabs.length > 0 && !groupContainsActive(group));
      }),
    );
    const tabGaps = (count: number) => Math.max(0, count - 1) * tabGap;
    let sectionCount = 0;

    if (pinnedTabs.length > 0) sectionCount += 1;
    if (ungroupedTabs.length > 0) sectionCount += 1;
    sectionCount += visibleGroups.length;

    let totalWidth = Math.max(0, sectionCount - 1) * sectionGap;

    if (pinnedTabs.length > 0) {
      totalWidth += pinnedTabs.length * pinnedWidth + tabGaps(pinnedTabs.length);
      if (ungroupedTabs.length > 0 || visibleGroups.length > 0) totalWidth += pinnedBoundaryGap;
    }

    const tabLayouts = new Map<string, TabAllocatedLayout>();

    for (const tab of pinnedTabs) {
      tabLayouts.set(tab.id, { width: pinnedWidth, naturalWidth: pinnedWidth, mode: 'pinned', isOverflowing: false });
    }

    if (ungroupedTabs.length > 0) {
      totalWidth += tabGaps(ungroupedTabs.length);
      for (const tab of ungroupedTabs) {
        const metrics = metricsById.get(tab.id)!;
        const locked = lockedWidths.get(tab.id);

        if (locked === undefined) return null;
        const width = Math.max(iconTabWidth, Math.round(locked));
        const isIcon = width <= iconTabWidth;

        // Never leave a newly active tab collapsed as an icon or below activeHardMin under rapid-close lock.
        if (tab.isActive && (isIcon || width < Math.min(metrics.desiredWidth, activeHardMin))) return null;

        totalWidth += width;
        tabLayouts.set(tab.id, {
          width,
          naturalWidth:  metrics.naturalWidth,
          mode:          isIcon ? 'icon' : width < metrics.desiredWidth ? 'capped' : 'full',
          isOverflowing: !isIcon && width < metrics.naturalWidth,
        });
      }
    }

    const groupLayouts: TabGroupLayoutResult[] = [];

    for (const group of groups) {
      if (group.folded) {
        totalWidth += group.foldedWidth;
        for (const item of group.tabs) {
          const metrics = metricsById.get(item.id);

          if (metrics) tabLayouts.set(item.id, { width: compactIconWidth, naturalWidth: metrics.naturalWidth, mode: 'icon', isOverflowing: false });
        }
        groupLayouts.push({ id: group.id, presentation: 'folded', visibleTabIds: [], overflowCount: 0 });
        continue;
      }

      if (compactIds.has(group.id)) {
        const visible = Math.min(group.tabs.length, maxCompactIcons);
        const overflow = Math.max(0, group.tabs.length - visible);

        totalWidth += group.baseWidth + visible * compactIconWidth + (overflow > 0 ? groupOverflowWidth : 0) + tabGaps(visible + (overflow > 0 ? 1 : 0));
        for (const item of group.tabs) {
          const metrics = metricsById.get(item.id);

          if (metrics) tabLayouts.set(item.id, { width: compactIconWidth, naturalWidth: metrics.naturalWidth, mode: 'icon', isOverflowing: false });
        }
        groupLayouts.push({
          id:            group.id,
          presentation:  'compact',
          visibleTabIds: group.tabs.slice(0, visible).map(item => item.id),
          overflowCount: overflow,
        });
        continue;
      }

      totalWidth += group.baseWidth + tabGaps(group.tabs.length);
      for (const item of group.tabs) {
        const metrics = metricsById.get(item.id);

        if (!metrics) continue;
        const locked = lockedWidths.get(item.id);

        if (locked === undefined) return null;
        const width = Math.max(iconTabWidth, Math.round(locked));
        const isIcon = width <= iconTabWidth;

        // Never leave a newly active tab collapsed as an icon or below activeHardMin under rapid-close lock.
        if (metrics.tab.isActive && (isIcon || width < Math.min(metrics.desiredWidth, activeHardMin))) return null;

        totalWidth += width;
        tabLayouts.set(item.id, {
          width,
          naturalWidth:  metrics.naturalWidth,
          mode:          isIcon ? 'icon' : width < metrics.desiredWidth ? 'capped' : 'full',
          isOverflowing: !isIcon && width < metrics.naturalWidth,
        });
      }
      groupLayouts.push({
        id:            group.id,
        presentation:  'expanded',
        visibleTabIds: group.tabs.map(item => item.id),
        overflowCount: 0,
      });
    }

    return {
      totalWidth,
      tabLayouts,
      groupLayouts,
      hysteresis: {
        compactGroupIds: [...compactIds],
        iconTabIds:      [...tabLayouts.entries()].filter(([, layout]) => layout.mode === 'icon').map(([id]) => id),
      },
    };
  }
}

export function calculateTabStripLayout(input: TabStripLayoutInput): TabStripLayoutResult {
  return new TabStripLayoutAllocator(input).allocate();
}
