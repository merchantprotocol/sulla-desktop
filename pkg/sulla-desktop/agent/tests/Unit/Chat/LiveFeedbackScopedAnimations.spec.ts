// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The renderer build (webpack vue-loader and Vite alike) compiles <style scoped> with
// @vue/compiler-sfc, which renames every scoped @keyframes to `<name>-<scopeId>` and rewrites
// only the `animation` declarations inside that same style block. An animation named from an
// inline :style binding, from script, or from another style block keeps the original name and
// matches no keyframes, so it silently never runs (the composer glow never breathed).

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { compileStyle, parse, type SFCDescriptor } from '@vue/compiler-sfc';
import { describe, expect, it } from 'vitest';

const componentsRoot = path.resolve(__dirname, '../../../../pages/chat/components');

class ScopedAnimationAudit {
  static readonly scopeId = 'data-v-audit';
  private readonly descriptor: SFCDescriptor;

  constructor(readonly file: string) {
    this.descriptor = parse(readFileSync(path.join(componentsRoot, file), 'utf8'), { filename: file }).descriptor;
  }

  /** Every compiled style block of the component, as the renderer build emits it. */
  compiledBlocks(): string[] {
    return this.descriptor.styles.map((style) => {
      const source = style.src ? readFileSync(path.resolve(path.dirname(path.join(componentsRoot, this.file)), style.src), 'utf8') : style.content;

      return compileStyle({ source, filename: this.file, id: ScopedAnimationAudit.scopeId, scoped: style.scoped }).code;
    });
  }

  /** Original names of the @keyframes declared inside <style scoped> blocks. */
  scopedKeyframeNames(): string[] {
    return this.descriptor.styles.filter(style => style.scoped && !style.src)
      .flatMap(style => [...style.content.matchAll(/@keyframes\s+([\w-]+)/g)].map(match => match[1]));
  }

  /** Animation declarations in compiled CSS that still name a scoped keyframes by its original name. */
  danglingCssAnimations(): string[] {
    const scoped = new Set(this.scopedKeyframeNames());

    return this.compiledBlocks().flatMap(css => [...css.matchAll(/animation(?:-name)?\s*:\s*([^;}]+)/g)]
      .map(match => match[1].trim())
      .filter(value => value.split(/[\s,]+/).some(token => scoped.has(token))));
  }

  /** Template or script code that sets an animation directly (it would bypass the scoped rename). */
  directAnimationBindings(): string[] {
    const template = this.descriptor.template?.content ?? '';
    const script = `${ this.descriptor.script?.content ?? '' }\n${ this.descriptor.scriptSetup?.content ?? '' }`;
    const inline = [...template.matchAll(/:?style="([^"]*)"/g)].map(match => match[1]).filter(style => /animation/i.test(style));
    const scripted = [...script.matchAll(/[^\n]*(?:\.style\.animation|animationName|['"]animation['"]\s*:)[^\n]*/g)].map(match => match[0].trim());

    return [...inline, ...scripted];
  }
}

describe('live-feedback animations survive scoped CSS', () => {
  const components = ['composer/Composer.vue', 'composer/StatusRollup.vue', 'transcript/TypingBubble.vue', 'transcript/Transcript.vue'];

  // risk: live feedback — an animation that names a renamed scoped @keyframes never runs, so the user sees a frozen indicator.
  it.each(components)('%s only animates through scoped CSS that the compiler links to its keyframes', (file) => {
    const audit = new ScopedAnimationAudit(file);

    expect(audit.directAnimationBindings()).toEqual([]);
    expect(audit.danglingCssAnimations()).toEqual([]);
  });

  // risk: live feedback — the running composer glow must reference the compiled (renamed) breathing keyframes.
  it('wires the breathing class to the renamed composer-glow-breathe keyframes', () => {
    const css = new ScopedAnimationAudit('composer/Composer.vue').compiledBlocks().join('\n');
    const renamed = `composer-glow-breathe-${ ScopedAnimationAudit.scopeId.replace('data-v-', '') }`;

    expect(css).toContain(`@keyframes ${ renamed }`);
    expect(css).toMatch(new RegExp(`\\.is-breathing\\[${ ScopedAnimationAudit.scopeId }\\][^{]*\\{[^}]*animation:\\s*${ renamed }\\s+var\\(--glow-breath-duration`));
  });
});
