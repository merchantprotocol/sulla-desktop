/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { HtmlNavigation } from './htmlNavigation';

describe('HtmlNavigation',()=>{
  it('classifies browser, local and safe non-file schemes',()=>{
    const nav=new HtmlNavigation();
    expect(nav.classify('#section')).toBe('hash');
    expect(nav.classify('page.html?x=1#y')).toBe('relative');
    expect(nav.classify('https://example.com')).toBe('external');
    expect(nav.classify('mailto:a@example.com')).toBe('mailto');
    expect(nav.classify('tel:+15551234567')).toBe('tel');
  });
  it('normalizes relative traversal and drops query/hash',()=>{
    const nav=new HtmlNavigation();
    expect(nav.resolve('one/two/a.html','../other/./b.html?x=1#y')).toBe('one/other/b.html');
    expect(nav.resolve('folder/a.html','../other/./b.html?x=1#y')).toBe('other/b.html');
    expect(nav.resolve('folder/a.html','page.html?x=1#y')).toBe('folder/page.html');
  });
  it('refuses traversal above collection root',()=>{
    expect(new HtmlNavigation().resolve('a.html','../secret.html')).toBeNull();
  });
  it('returns null when backing up from the start',()=>{
    const nav=new HtmlNavigation();
    expect(nav.back()).toBeNull();
    nav.push('a.html');
    expect(nav.back()).toBeNull();
  });
  it('supports back and forward, then truncates forward history after new navigation',()=>{
    const nav=new HtmlNavigation();
    nav.push('a.html');nav.push('b.html');nav.push('c.html');
    expect(nav.back()).toBe('b.html');
    expect(nav.back()).toBe('a.html');
    expect(nav.forward()).toBe('b.html');
    nav.push('d.html');
    expect(nav.canForward).toBe(false);
    expect(nav.forward()).toBeNull();
    expect(nav.back()).toBe('b.html');
  });

  // Story: Failed Back/Forward navigation restores the committed history index and collection switches reset history cleanly
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N3)
  // Catches: broken snapshot/restore rollback, wrong peek/replaceCurrent behavior, or leaked history entries after reset()
  it('supports snapshot/restore rollback, peek, replaceCurrent, and reset',()=>{
    const nav=new HtmlNavigation();
    nav.push('a.html');nav.push('b.html');nav.push('c.html');
    const committed=nav.snapshot();
    expect(nav.peek('back')).toBe('b.html');
    expect(nav.peek('forward')).toBeNull();
    expect(nav.back()).toBe('b.html');
    expect(nav.current).toBe('b.html');
    nav.restore(committed);
    expect(nav.current).toBe('c.html');
    expect(nav.canBack).toBe(true);
    expect(nav.canForward).toBe(false);
    nav.replaceCurrent('c-renamed.html');
    expect(nav.current).toBe('c-renamed.html');
    nav.reset('other/start.html');
    expect(nav.current).toBe('other/start.html');
    expect(nav.canBack).toBe(false);
    expect(nav.canForward).toBe(false);
  });

  // Story: Relative ../ links between job pages and the site index navigate, and no link can escape the collection
  // Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP2, FP5
  // Catches: ../ links failing to resolve against the current page's folder, or encoded/absolute/scheme hrefs resolving to a path
  describe('FP2/FP5 ../ link resolution',()=>{
    const nav=new HtmlNavigation();
    const cur='Projects/site/2026-12-28-bath/index.html';
    it('resolves up to the index, to siblings and into child media',()=>{
      expect(nav.resolve(cur,'../index.html')).toBe('Projects/site/index.html');
      expect(nav.resolve(cur,'../2026-12-28-roof/inputs.html')).toBe('Projects/site/2026-12-28-roof/inputs.html');
      expect(nav.resolve('Projects/site/index.html','2026-12-28-bath/index.html#top')).toBe('Projects/site/2026-12-28-bath/index.html');
      expect(nav.resolve(cur,'../../../index.html')).toBe('index.html');
      expect(nav.resolve(cur,' ../index.html ')).toBe('Projects/site/index.html');
    });
    it.each([
      '../../../../x.html','../../../../../etc/passwd',' /etc/passwd','/etc/passwd','\\x.html','a\\b.html','x%00.html','x\0.html',
      'file:///etc/passwd','javascript:alert(1)','//evil.example/x.html',
      '%2e%2e','%2e%2e/x.html','a/%2e%2e/x.html','.%2e/x.html','%2e./x.html','..%2fx.html','a%2f..%2f..%2fx.html','a%5cb.html','%2E%2E/x.html',
    ])('refuses %j at nested depth',href=>{
      expect(nav.resolve(cur,href)).toBeNull();
    });
  });
});
