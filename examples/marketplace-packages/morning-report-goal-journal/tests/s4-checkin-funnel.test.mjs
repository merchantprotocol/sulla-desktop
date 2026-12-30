// SPDX-License-Identifier: GPL-2.0-or-later
// S4 checkin-funnel.html in JSDOM on a fresh install: Morning stages 1→7 and Evening end
// to end with a scripted goal-coach, journal.json persisted through the bridge and
// surviving a reload, greeting personalised only when settings.displayName is set.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { CoachChatScript } from './lib/CoachChatScript.mjs';
import { FreshInstallFixture } from './lib/FreshInstallFixture.mjs';
import { FunnelWalker } from './lib/FunnelWalker.mjs';
import { MockSullaAppBridge } from './lib/MockSullaAppBridge.mjs';
import { PackageLayout } from './lib/PackageLayout.mjs';
import { PageHarness } from './lib/PageHarness.mjs';
import { PackagePaths } from './lib/PackagePaths.mjs';

const layout = new PackageLayout();
const TARGET = PackagePaths.APP_TARGET;
const PERSONAL_NAME_RE = /jonathon|byrdziak/i;

describe('S4 check-in funnel on a fresh install', () => {
  let fx;
  let appDir;
  let manifest;
  const harnesses = [];

  beforeEach(async () => {
    const { FilesAppManifestParser } = await import('@pkg/main/filesApp/FilesAppManifestParser');

    fx = await FreshInstallFixture.create({ layout });
    appDir = fx.installApp().appDir;
    manifest = new FilesAppManifestParser().parse(fs.readFileSync(path.join(appDir, '_sulla-app.yaml')), TARGET).manifest;
  });
  afterEach(() => {
    while (harnesses.length) harnesses.pop().close();
    fx.dispose();
  });

  const open = async (hash) => {
    const bridge = new MockSullaAppBridge({ appDir, manifest, coach: new CoachChatScript(), page: 'checkin-funnel.html' });
    const h = await new PageHarness({ appDir, page: 'checkin-funnel.html', bridge, hash }).open();

    harnesses.push(h);

    return { h, bridge, walker: new FunnelWalker(h) };
  };
  const journal = () => JSON.parse(fs.readFileSync(path.join(appDir, 'journal.json'), 'utf8'));
  const setDisplayName = (name) => {
    const j = journal();

    j.settings = { ...(j.settings || {}), displayName: name };
    fs.writeFileSync(path.join(appDir, 'journal.json'), JSON.stringify(j, null, 2));
  };
  const commitViaChat = async (walker, bridge) => {
    await walker.waitForCoachTurns(1);
    await walker.harness.settle(2800);
    await walker.sendChat('Yes, I commit to that.');
    await walker.waitForCoachTurns(2);
    await walker.harness.settle(2800);
    await walker.sendChat('Because finishing this outline proves I can start before I feel ready.');
    await walker.waitForCoachTurns(3);
    await walker.harness.settle(2800);
    assert.equal(bridge.chatSends.length, 3);
  };

  // risk: core business rule + data accuracy — a morning commit must land in journal.json
  it('Morning: stages 1→7, coach proposal → commit, journal written via bridge and survives reload', async () => {
    const { h, bridge, walker } = await open('#morning');

    assert.equal(walker.stageNumber(), 1);
    await walker.walkTo(7);
    await commitViaChat(walker, bridge);

    assert.deepEqual(h.errors, []);
    assert.deepEqual(bridge.protocolErrors, []);
    assert.ok(bridge.writes.length > 0 && bridge.writes.every(w => w.path === 'journal.json'), `unexpected writes: ${ bridge.writes.map(w => w.path) }`);
    assert.ok(bridge.chatSends.every(s => s.threadKey === 'morning-checkin'), 'morning turns must use the morning-checkin thread');
    assert.equal(bridge.chatSends[0].context?.mode, 'morning');

    const j = journal();

    assert.ok(j.today.morningCompletedAt, 'morningCompletedAt not set after commit');
    assert.equal(j.today.pinnedWhy, 'Because finishing this moves the sample goal forward');
    assert.equal(j.today.premortem, 'If I catch myself reorganizing tabs, then I will do 5 minutes of Step 1');
    assert.deepEqual(j.today.avoidList, ['Checking the sample inbox before noon']);
    assert.ok((j.goals.daily || []).some(d => /first 200 words/.test(d.title || '')), 'committed action not saved as a daily goal');
    const session = (j.history || []).find(e => e && e.morningSession)?.morningSession;

    assert.ok(session, 'committed morning session not persisted to history');
    assert.ok(session.completedAt && session.why, 'session missing completedAt/why');
    assert.ok(Array.isArray(session.messages) && session.messages.length >= 6, `session transcript not persisted (${ session.messages?.length })`);
    assert.equal(j.drafts.morning, null, 'draft should be cleared once committed');
    assert.equal(j.streak.current, 1);

    // reload: a new page over the written journal shows the committed session, sends nothing
    h.close();
    const reload = await open('#morning');

    await reload.h.settle(600);
    assert.deepEqual(reload.h.errors, []);
    assert.equal(reload.bridge.chatSends.length, 0, 'reload must not re-send to the coach');
    // committed drafts are cleared by design; the reloaded page must show today's lock instead
    assert.match(reload.h.text('#cf-note'), /locked at/i, `reload lost the committed morning: note="${ reload.h.text('#cf-note') }"`);
    assert.equal(reload.h.$('#cf-note').hidden, false);
    const after = journal();

    assert.deepEqual(after.today, j.today, 'reload rewrote today');
    assert.deepEqual(after.history, j.history, 'reload rewrote history');
  });

  it('Evening: stages walked, coach proposal → commit, tomorrow plan persisted', async () => {
    const { h, bridge, walker } = await open('#evening');

    assert.match(h.text('#cf-eyebrow'), /evening/i);
    while (bridge.chatSends.length === 0 && walker.stageNumber() < 7) await walker.advanceStage();
    assert.ok(bridge.chatSends.length >= 1, `evening never reached the coach (trace: ${ walker.trace.join(', ') })`);
    await commitViaChat(walker, bridge);

    assert.deepEqual(h.errors, []);
    assert.deepEqual(bridge.protocolErrors, []);
    assert.ok(bridge.chatSends.every(s => s.threadKey === 'evening-autopsy'));
    assert.equal(bridge.chatSends[0].context?.mode, 'evening');
    const j = journal();

    assert.ok(j.today.eveningCompletedAt, 'eveningCompletedAt not set');
    assert.equal(j.tomorrowPlan.firstMove?.title, 'Open the sample outline and write one heading');
    assert.match(j.tomorrowPlan.trapToKill, /one more video/);
    assert.ok((j.excuses || []).some(e => /one more video/i.test(e.text || '')), 'excuse not logged');
    assert.ok((j.history || []).some(e => e && e.eveningSession), 'committed evening session not persisted to history');
    assert.equal(j.drafts.evening, null);
  });

  // risk: privacy — the shipped page must never greet a fresh user by the author's name
  it('greeting shows no personal name when settings.displayName is empty', async () => {
    assert.equal(journal().settings?.displayName ?? '', '');
    const { h } = await open('#morning');
    const opener = h.text('#cf-log');

    assert.ok(opener.length > 0, 'no opener rendered');
    assert.doesNotMatch(opener, PERSONAL_NAME_RE);
    assert.doesNotMatch(opener, /^S?(Morning|Evening),\s+\S+?\./, `opener addresses someone by name: ${ opener.slice(0, 80) }`);
    assert.doesNotMatch(opener, /,\s*(undefined|null)\b/);
    assert.deepEqual(h.errors, []);
  });

  it('greeting uses settings.displayName when set', async () => {
    setDisplayName('Avery');
    const { h } = await open('#morning');

    assert.match(h.text('#cf-log'), /Avery/);
    assert.doesNotMatch(h.text('body'), PERSONAL_NAME_RE);
    assert.deepEqual(h.errors, []);
  });
});
