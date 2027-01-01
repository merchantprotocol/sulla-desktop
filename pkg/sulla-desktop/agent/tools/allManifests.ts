// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Every tool manifest in one list, without registering anything. The registry,
// the tool-placements generator and the placement tests all read this list.

import { agentToolManifests } from './agents/manifests';
import { applescriptToolManifests } from './applescript/manifests';
import { birchToolManifests } from './birch/manifests';
import { bookmarkToolManifests } from './bookmarks/manifests';
import { budgetToolManifests } from './budget/manifests';
import { bridgeToolManifests } from './bridge/manifests';
import { browserToolManifests } from './browser/manifests';
import { calendarToolManifests } from './calendar/manifests';
import { captureToolManifests } from './capture/manifests';
import { chatToolManifests } from './chat/manifests';
import { clerkToolManifests } from './clerk/manifests';
import { twilioToolManifests } from './twilio/manifests';
import { conversationServersToolManifests } from './conversation_servers/manifests';
import { desktopToolManifests } from './desktop/manifests';
import { desktopTabsToolManifests } from './desktop_tabs/manifests';
import { dockerToolManifests } from './docker/manifests';
import { domainMemoryToolManifests } from './domainmemory/manifests';
import { episodicToolManifests } from './episodic/manifests';
import { extensionsToolManifests } from './extensions/manifests';
import { filesToolManifests } from './files/manifests';
import { filesSurfaceToolManifests } from './files_surface/manifests';
import { functionToolManifests } from './function/manifests';
import { gdriveToolManifests } from './gdrive/manifests';
import { githubToolManifests } from './github/manifests';
import { integrationsToolManifests } from './integrations/manifests';
import { ledgerToolManifests } from './ledger/manifests';
import { mailToolManifests } from './mail/manifests';
import { marketplaceToolManifests } from './marketplace/manifests';
import { memoryInboxToolManifests } from './memoryinbox/manifests';
import { memoryPackToolManifests } from './memorypacks/manifests';
import { metaToolManifests } from './meta/manifests';
import { mobileToolManifests } from './mobile/manifests';
import { modelsToolManifests } from './models/manifests';
import { notifyToolManifests } from './notify/manifests';
import { orgToolManifests } from './org/manifests';
import { pgToolManifests } from './pg/manifests';
import { redisToolManifests } from './redis/manifests';
import { rulesToolManifests } from './rules/manifests';
import { secretaryToolManifests } from './secretary/manifests';
import { settingsToolManifests } from './settings/manifests';
import { skillsToolManifests } from './skills/manifests';
import { slackToolManifests } from './slack/manifests';
import { uiToolManifests } from './ui/manifests';
import { supportToolManifests } from './support/manifests';
import { workflowToolManifests } from './workflow/manifests';
import { workspacesToolManifests } from './workspaces/manifests';
import { videoToolManifests } from './video/manifests';

import type { ToolManifest } from './registry';

export const allToolManifests: ToolManifest[] = [
  ...agentToolManifests,
  ...applescriptToolManifests,
  ...birchToolManifests,
  ...bookmarkToolManifests,
  ...budgetToolManifests,
  ...bridgeToolManifests,
  ...browserToolManifests,
  ...calendarToolManifests,
  ...chatToolManifests,
  ...clerkToolManifests,
  ...twilioToolManifests,
  ...conversationServersToolManifests,
  ...captureToolManifests,
  ...desktopToolManifests,
  ...desktopTabsToolManifests,
  ...dockerToolManifests,
  ...domainMemoryToolManifests,
  ...extensionsToolManifests,
  ...episodicToolManifests,
  ...functionToolManifests,
  ...filesToolManifests,
  ...filesSurfaceToolManifests,
  ...gdriveToolManifests,
  ...githubToolManifests,
  ...integrationsToolManifests,
  ...mailToolManifests,
  ...marketplaceToolManifests,
  ...memoryPackToolManifests,
  ...memoryInboxToolManifests,
  ...metaToolManifests,
  ...mobileToolManifests,
  ...modelsToolManifests,
  ...notifyToolManifests,
  ...orgToolManifests,
  ...pgToolManifests,
  ...redisToolManifests,
  ...rulesToolManifests,
  ...ledgerToolManifests,
  ...secretaryToolManifests,
  ...settingsToolManifests,
  ...skillsToolManifests,
  ...slackToolManifests,
  ...uiToolManifests,
  ...videoToolManifests,
  ...supportToolManifests,
  ...workflowToolManifests,
  ...workspacesToolManifests,
];
