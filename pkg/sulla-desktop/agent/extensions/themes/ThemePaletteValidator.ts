// SPDX-License-Identifier: GPL-2.0-or-later

export interface ThemePaletteColors {
  bg: string;
  'surface-1': string;
  'surface-2': string;
  'surface-3': string;
  text: string;
  'text-secondary': string;
  accent: string;
}

export interface ThemePaletteVariant {
  mode: 'light' | 'dark';
  colors: ThemePaletteColors;
}

export interface ThemePalette {
  key: string;
  label: string;
  variants: ThemePaletteVariant[];
}

/** Validates the standalone, data-only theme palette contract. */
export class ThemePaletteValidator {
  private static readonly PALETTE_KEYS = ['key', 'label', 'variants'] as const;
  private static readonly VARIANT_KEYS = ['mode', 'colors'] as const;
  private static readonly COLOR_KEYS = [
    'bg',
    'surface-1',
    'surface-2',
    'surface-3',
    'text',
    'text-secondary',
    'accent',
  ] as const;
  private static readonly SURFACE_KEYS = ['bg', 'surface-1', 'surface-2', 'surface-3'] as const;
  private static readonly CONTRAST_THRESHOLD = 4.5;
  private static readonly COLOR_PATTERN = /^#[0-9A-F]{6}$/;
  private static readonly KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  private static readonly LABEL_PATTERN = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .,'’!()&+-]*$/u;

  /** Returns a fresh, typed copy only when every part of the palette is valid. */
  validate(value: unknown): ThemePalette | undefined {
    try {
      const palette = this.readRecord(value, ThemePaletteValidator.PALETTE_KEYS);
      if (!palette) return undefined;

      const key = palette.key;
      const label = palette.label;
      if (
        typeof key !== 'string' ||
        key.length > 64 ||
        key !== key.trim() ||
        !ThemePaletteValidator.KEY_PATTERN.test(key)
      ) {
        return undefined;
      }
      if (
        typeof label !== 'string' ||
        label.length < 1 ||
        label.length > 80 ||
        label !== label.trim() ||
        !ThemePaletteValidator.LABEL_PATTERN.test(label)
      ) {
        return undefined;
      }

      const variantItems = this.readArray(palette.variants, 1, 2);
      if (!variantItems) return undefined;

      const seenModes = new Set<'light' | 'dark'>();
      const variants: ThemePaletteVariant[] = [];
      for (const item of variantItems) {
        const variant = this.readRecord(item, ThemePaletteValidator.VARIANT_KEYS);
        if (!variant || (variant.mode !== 'light' && variant.mode !== 'dark') || seenModes.has(variant.mode)) {
          return undefined;
        }
        const colors = this.readColors(variant.colors);
        if (!colors) return undefined;
        seenModes.add(variant.mode);
        variants.push({ mode: variant.mode, colors });
      }

      return { key, label, variants };
    } catch {
      // Proxies and other hostile object shapes must fail closed rather than escape validation.
      return undefined;
    }
  }

  private readRecord(value: unknown, expectedKeys: readonly string[]): Record<string, unknown> | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;

    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== expectedKeys.length || expectedKeys.some((key) => !ownKeys.includes(key))) {
      return undefined;
    }
    const snapshot: Record<string, unknown> = Object.create(null);
    for (const key of expectedKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return undefined;
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  }

  private readArray(value: unknown, minLength: number, maxLength: number): unknown[] | undefined {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    const length = value.length;
    if (!Number.isInteger(length) || length < minLength || length > maxLength) return undefined;

    const ownKeys = Reflect.ownKeys(value);
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      ownKeys.length !== length + 1 ||
      !ownKeys.includes('length') ||
      !lengthDescriptor ||
      !('value' in lengthDescriptor) ||
      lengthDescriptor.value !== length
    ) {
      return undefined;
    }
    const values: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      if (!ownKeys.includes(String(index))) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return undefined;
      values.push(descriptor.value);
    }
    return values;
  }

  private readColors(value: unknown): ThemePaletteColors | undefined {
    const colors = this.readRecord(value, ThemePaletteValidator.COLOR_KEYS);
    if (!colors) return undefined;

    const copy = {} as ThemePaletteColors;
    for (const key of ThemePaletteValidator.COLOR_KEYS) {
      const color = colors[key];
      if (
        typeof color !== 'string' ||
        color.length !== 7 ||
        !ThemePaletteValidator.COLOR_PATTERN.test(color)
      ) {
        return undefined;
      }
      copy[key] = color;
    }

    for (const surface of ThemePaletteValidator.SURFACE_KEYS) {
      if (
        this.contrastRatio(copy.text, copy[surface]) < ThemePaletteValidator.CONTRAST_THRESHOLD ||
        this.contrastRatio(copy['text-secondary'], copy[surface]) < ThemePaletteValidator.CONTRAST_THRESHOLD
      ) {
        return undefined;
      }
    }
    return copy;
  }

  private contrastRatio(foreground: string, background: string): number {
    const foregroundLuminance = this.relativeLuminance(foreground);
    const backgroundLuminance = this.relativeLuminance(background);
    const lighter = Math.max(foregroundLuminance, backgroundLuminance);
    const darker = Math.min(foregroundLuminance, backgroundLuminance);
    return (lighter + 0.05) / (darker + 0.05);
  }

  private relativeLuminance(color: string): number {
    const channels = [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16) / 255);
    const linearChannels = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * linearChannels[0] + 0.7152 * linearChannels[1] + 0.0722 * linearChannels[2];
  }
}
