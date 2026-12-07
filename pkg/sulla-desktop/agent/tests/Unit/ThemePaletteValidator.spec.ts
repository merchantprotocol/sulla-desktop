// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { ThemePaletteValidator, type ThemePaletteColors } from '../../extensions/themes/ThemePaletteValidator';

describe('theme palette validator', () => {
  const validator = new ThemePaletteValidator();

  const lightColors: ThemePaletteColors = {
    bg: '#FFFFFF',
    'surface-1': '#F4F4F4',
    'surface-2': '#EEEEEE',
    'surface-3': '#E5E5E5',
    text: '#000000',
    'text-secondary': '#666666',
    accent: '#3366CC',
  };
  const darkColors: ThemePaletteColors = {
    bg: '#000000',
    'surface-1': '#121212',
    'surface-2': '#202020',
    'surface-3': '#303030',
    text: '#FFFFFF',
    'text-secondary': '#CCCCCC',
    accent: '#89B4FA',
  };

  const makePalette = (variants: unknown[] = [{ mode: 'light', colors: { ...lightColors } }]) => ({
    key: 'ocean-blue',
    label: 'Ocean Blue',
    variants,
  });

  it('accepts a valid single light palette and returns an independent nested copy', () => {
    // risk: untrusted palette data is retained by reference and can change after validation
    const input = makePalette();
    const result = validator.validate(input);

    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    expect(result?.variants).not.toBe(input.variants);
    const inputColors = (input.variants[0] as { colors: ThemePaletteColors }).colors;
    expect(result?.variants[0].colors).not.toBe(inputColors);
    if (!result) throw new Error('expected validated palette');

    result.variants[0].colors.bg = '#EEEEEE';
    expect(inputColors.bg).toBe('#FFFFFF');
    inputColors.text = '#111111';
    expect(result.variants[0].colors.text).toBe('#000000');
  });

  it('accepts a paired palette with exactly one explicit light and dark variant', () => {
    // risk: consumers receive ambiguous variants or an implicit mode when rendering a theme
    expect(
      validator.validate(
        makePalette([
          { mode: 'light', colors: { ...lightColors } },
          { mode: 'dark', colors: { ...darkColors } },
        ]),
      ),
    ).toMatchObject({
      key: 'ocean-blue',
      variants: [{ mode: 'light' }, { mode: 'dark' }],
    });
  });

  it('rejects malformed records, extra or missing fields, and unsafe/non-data labels', () => {
    // risk: unexpected fields or executable-looking labels leak into downstream theme consumers
    expect(validator.validate(null)).toBeUndefined();
    expect(validator.validate({ ...makePalette(), extra: true })).toBeUndefined();
    expect(validator.validate({ key: 'ocean-blue', label: 'Ocean Blue' })).toBeUndefined();

    const accessorPalette = makePalette();
    Object.defineProperty(accessorPalette, 'key', { enumerable: true, get: () => 'ocean-blue' });
    expect(validator.validate(accessorPalette)).toBeUndefined();

    expect(
      validator.validate(makePalette([{ mode: 'light', colors: { ...lightColors, extra: '#FFFFFF' } }])),
    ).toBeUndefined();
    const missingColors = { ...lightColors };
    Reflect.deleteProperty(missingColors, 'accent');
    expect(validator.validate(makePalette([{ mode: 'light', colors: missingColors }]))).toBeUndefined();
    expect(
      validator.validate(makePalette([{ mode: 'light', colors: { ...lightColors, accent: undefined } }])),
    ).toBeUndefined();

    expect(validator.validate({ ...makePalette(), key: 'Ocean Blue' })).toBeUndefined();
    expect(validator.validate({ ...makePalette(), key: 'ocean--blue' })).toBeUndefined();
    expect(validator.validate({ ...makePalette(), key: 'ocean-blue\n' })).toBeUndefined();
    expect(validator.validate({ ...makePalette(), label: '  Ocean Blue' })).toBeUndefined();
    expect(validator.validate({ ...makePalette(), label: 'a'.repeat(81) })).toBeUndefined();
    expect(validator.validate({ ...makePalette(), label: '<style>body</style>' })).toBeUndefined();
    expect(validator.validate({ ...makePalette(), label: 'https://example.invalid' })).toBeUndefined();
  });

  it('rejects empty, oversized, implicit, or duplicate variants', () => {
    // risk: malformed theme mode sets bypass rendering assumptions or override a selected variant
    expect(validator.validate(makePalette([]))).toBeUndefined();
    expect(
      validator.validate(
        makePalette([
          { mode: 'light', colors: { ...lightColors } },
          { mode: 'dark', colors: { ...darkColors } },
          { mode: 'light', colors: { ...lightColors } },
        ]),
      ),
    ).toBeUndefined();
    expect(validator.validate(makePalette([{ colors: { ...lightColors } }]))).toBeUndefined();
    expect(
      validator.validate(
        makePalette([
          { mode: 'light', colors: { ...lightColors } },
          { mode: 'light', colors: { ...lightColors } },
        ]),
      ),
    ).toBeUndefined();
  });

  it('rejects non-canonical colors, CSS expressions, URLs, and malformed color values', () => {
    // risk: arbitrary CSS or URL payloads are interpreted as styles instead of palette color data
    for (const invalidColor of [
      '#fff',
      '#3366C',
      '#ffffff',
      '#3366CC\n',
      'red',
      'var(--text)',
      'url(https://example.invalid)',
      'rgb(0, 0, 0)',
      '#GG0000',
    ]) {
      expect(
        validator.validate(makePalette([{ mode: 'light', colors: { ...lightColors, accent: invalidColor } }])),
      ).toBeUndefined();
    }
  });

  it('enforces WCAG AA text contrast against every surface and both text roles', () => {
    // risk: low-contrast foregrounds become unreadable on any supported theme surface
    const surfaces = ['bg', 'surface-1', 'surface-2', 'surface-3'] as const;
    const blackSurfaces: ThemePaletteColors = {
      ...lightColors,
      bg: '#000000',
      'surface-1': '#000000',
      'surface-2': '#000000',
      'surface-3': '#000000',
    };

    for (const surface of surfaces) {
      const colors = { ...blackSurfaces, text: '#777777', 'text-secondary': '#767676', [surface]: '#FFFFFF' };
      expect(validator.validate(makePalette([{ mode: 'light', colors }]))).toBeUndefined();
    }
    for (const surface of surfaces) {
      const colors = { ...blackSurfaces, text: '#767676', 'text-secondary': '#777777', [surface]: '#FFFFFF' };
      expect(validator.validate(makePalette([{ mode: 'light', colors }]))).toBeUndefined();
    }
  });
});
