// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type PlaybookStatus = 'working' | 'done' | 'error';
export type PlaybookTheme = 'light' | 'dark';

export interface PublishPlaybookRawInput {
  name?:                  unknown;
  project?:               unknown;
  spec?:                  unknown;
  specFile?:              unknown;
  status?:                unknown;
  focus?:                 unknown;
  acknowledgeHumanEdits?: unknown;
}

export interface ValidatedPublishRequest {
  name:                  string;
  project:               string;
  spec?:                 Record<string, unknown>;
  specFile?:             string;
  status:                PlaybookStatus;
  focus:                 boolean;
  acknowledgeHumanEdits: boolean;
}

export interface NormalizedPlaybookSpec {
  theme?: PlaybookTheme;
  blocks: Record<string, unknown>[];
}

/**
 * Validates `chat/publish_playbook` arguments and Playbook JSON specs before
 * rendering. Refuses missing/invalid fields by exact field path, oversized raw
 * specs, markdown blocks, and markdown tables or prose embedded in text fields.
 */
export class PlaybookSpecValidator {
  private static readonly SULLA_FILES_ROOT = '/mnt/sulla-files/';
  private static readonly MAX_DEPTH = 8;
  private static readonly MAX_RAW_SPEC_BYTES = 512_000;
  private static readonly SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/i;
  private static readonly FORBIDDEN_NAME_CHARS_RE = /[\\/\0\r\n]/;

  private static readonly VALID_STATUSES: ReadonlySet<string> = new Set(['working', 'done', 'error']);
  private static readonly VALID_THEMES: ReadonlySet<string> = new Set(['light', 'dark']);
  private static readonly VALID_BLOCK_STATUSES: ReadonlySet<string> = new Set(['good', 'warn', 'crit', 'serious', 'info', 'neutral']);
  private static readonly VALID_TABLE_COL_TYPES: ReadonlySet<string> = new Set(['text', 'num', 'delta', 'bar', 'status']);

  private static readonly MARKDOWN_BLOCK_TYPES: ReadonlySet<string> = new Set([
    'markdown', 'md', 'mdx', 'html', 'raw', 'text', 'paragraph', 'prose',
  ]);

  private static readonly BODY_BLOCK_TYPES: ReadonlySet<string> = new Set([
    'line', 'area', 'bars', 'stacked', 'donut', 'meters', 'gauge', 'heatmap', 'table', 'timeline', 'bullets',
  ]);

  private static readonly ALL_BLOCK_TYPES: ReadonlySet<string> = new Set([
    'heading', 'stats', 'kpis', 'hero', 'callout', 'grid', 'tabs', 'dashboard', 'hbars', 'breakdown', 'funnel',
    'line', 'area', 'bars', 'stacked', 'donut', 'meters', 'gauge', 'heatmap', 'table', 'timeline', 'bullets',
  ]);

  private static readonly MARKDOWN_CHECKS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
    { label: 'markdown table', pattern: /(?:^|\n)\s*\|?[^\n|]+\|[^\n]*\n\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?/ },
    { label: 'markdown fenced code block', pattern: /(?:^|\n)\s*```/ },
    { label: 'markdown heading', pattern: /(?:^|\n)\s*#{1,6}\s+\S/ },
    { label: 'markdown task list', pattern: /(?:^|\n)\s*[-*+]\s+\[[ xX]\]\s+/ },
    { label: 'markdown bullet list', pattern: /(?:^|\n)\s*[-*+]\s+\S[^\n]*\n\s*[-*+]\s+\S/ },
    { label: 'markdown link', pattern: /\[[^\]\n]+\]\((?:https?:\/\/|\/|#)[^)\s]+\)/ },
    { label: 'markdown bold syntax', pattern: /\*\*[^*\n]{2,}\*\*/ },
  ];

  validateRequest(raw: PublishPlaybookRawInput): ValidatedPublishRequest {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) {
      throw new Error('Missing required field: name (must start with "Playbook", e.g. "Playbook · Goal title").');
    }
    if (!name.startsWith('Playbook') || PlaybookSpecValidator.FORBIDDEN_NAME_CHARS_RE.test(name)) {
      throw new Error('Invalid field name: must start with "Playbook" and must not contain /, \\, NUL, CR, or LF (e.g. "Playbook · Goal title").');
    }

    const project = typeof raw.project === 'string' ? raw.project.trim() : '';
    if (!project) {
      throw new Error('Missing required field: project (must be a project slug using letters, numbers, hyphens, or underscores).');
    }
    if (!PlaybookSpecValidator.SLUG_RE.test(project)) {
      throw new Error('Invalid field project: must be a project slug (letters, numbers, hyphens, underscores).');
    }

    const hasSpec = raw.spec !== undefined && raw.spec !== null;
    const rawSpecFile = typeof raw.specFile === 'string' ? raw.specFile.trim() : '';
    const hasSpecFile = raw.specFile !== undefined && raw.specFile !== null && rawSpecFile.length > 0;
    if (raw.specFile !== undefined && raw.specFile !== null && typeof raw.specFile !== 'string') {
      throw new Error('Invalid field specFile: expected a Sulla Files path string.');
    }
    if (hasSpec && hasSpecFile) {
      throw new Error('Pass either spec or specFile, not both.');
    }
    if (!hasSpec && !hasSpecFile) {
      throw new Error('Missing required field: pass either spec (object) or specFile (Sulla Files path).');
    }

    let specObject: Record<string, unknown> | undefined;
    if (hasSpec) {
      if (!this.isPlainObject(raw.spec)) {
        throw new Error('Invalid field spec: expected a JSON object with a "blocks" array.');
      }
      specObject = raw.spec;
    }

    const specFile = hasSpecFile ? this.normalizeSpecFilePath(rawSpecFile) : undefined;

    const statusRaw = raw.status === undefined || raw.status === null || raw.status === '' ? 'working' : String(raw.status);
    if (!PlaybookSpecValidator.VALID_STATUSES.has(statusRaw)) {
      throw new Error(`Invalid field status: "${ statusRaw }". Must be one of: working, done, error.`);
    }

    const focus = raw.focus === true;
    const acknowledgeHumanEdits = raw.acknowledgeHumanEdits === true;

    return {
      name,
      project,
      spec: specObject,
      specFile,
      status: statusRaw as PlaybookStatus,
      focus,
      acknowledgeHumanEdits,
    };
  }

  normalizeSpecFilePath(value: string): string {
    const trimmed = value.trim().replaceAll('\\', '/');
    if (!trimmed) {
      throw new Error('Invalid field specFile: path must identify a JSON file inside Sulla Files.');
    }
    const rootNoSlash = PlaybookSpecValidator.SULLA_FILES_ROOT.slice(0, -1);
    const isRoot = trimmed === rootNoSlash || trimmed === PlaybookSpecValidator.SULLA_FILES_ROOT;
    const isSullaAbsolute = isRoot || trimmed.startsWith(PlaybookSpecValidator.SULLA_FILES_ROOT);
    if (isRoot) {
      throw new Error('Invalid field specFile: path points to the Sulla Files root folder, not a JSON file.');
    }
    if ((trimmed.startsWith('/') && !isSullaAbsolute) || /^[a-zA-Z]:\//.test(trimmed) || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) {
      throw new Error('Invalid field specFile: path must be relative to Sulla Files or begin with /mnt/sulla-files/.');
    }
    const relative = isSullaAbsolute ? trimmed.slice(PlaybookSpecValidator.SULLA_FILES_ROOT.length) : trimmed;
    if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid field specFile: path must identify a file inside Sulla Files without "." or ".." segments.');
    }
    return `${ PlaybookSpecValidator.SULLA_FILES_ROOT }${ relative }`;
  }

  validateSpec(spec: unknown): NormalizedPlaybookSpec {
    if (!this.isPlainObject(spec)) {
      throw new Error('Invalid field spec: expected a JSON object with a "blocks" array (see playbook-example.json).');
    }

    const rawBytes = Buffer.byteLength(JSON.stringify(spec), 'utf8');
    if (rawBytes > PlaybookSpecValidator.MAX_RAW_SPEC_BYTES) {
      throw new Error(`Playbook spec is over the ~120 KB rendered size limit (${ Math.round(rawBytes / 1024) } KB raw JSON); trim old Log lines or long tables.`);
    }

    if ('markdown' in spec || 'md' in spec) {
      throw new Error('Invalid field spec: markdown content is not allowed in Playbooks. Use structured kit blocks in "blocks".');
    }

    let theme: PlaybookTheme | undefined;
    if (spec.theme !== undefined && spec.theme !== null && spec.theme !== '') {
      if (typeof spec.theme !== 'string' || !PlaybookSpecValidator.VALID_THEMES.has(spec.theme)) {
        throw new Error(`Invalid field spec.theme: must be "light" or "dark".`);
      }
      theme = spec.theme as PlaybookTheme;
    }

    let blocks: unknown[];
    if (spec.blocks !== undefined) {
      if (!Array.isArray(spec.blocks) || spec.blocks.length === 0) {
        throw new Error('Invalid field spec.blocks: must be a non-empty array of kit blocks.');
      }
      blocks = spec.blocks;
    } else if (typeof spec.type === 'string') {
      blocks = [spec];
    } else {
      throw new Error('Missing required field: spec.blocks (must be a non-empty array of kit blocks).');
    }

    const validatedBlocks: Record<string, unknown>[] = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const path = spec.blocks !== undefined ? `spec.blocks[${ index }]` : 'spec';
      validatedBlocks.push(this.validateBlock(blocks[index], path, 0));
    }

    return { theme, blocks: validatedBlocks };
  }

  private validateBlock(raw: unknown, path: string, depth: number): Record<string, unknown> {
    if (depth > PlaybookSpecValidator.MAX_DEPTH) {
      throw new Error(`Invalid field ${ path }: block nesting exceeds maximum depth of ${ PlaybookSpecValidator.MAX_DEPTH }.`);
    }
    if (!this.isPlainObject(raw)) {
      throw new Error(`Invalid field ${ path }: expected a block object.`);
    }
    if ('markdown' in raw || 'md' in raw) {
      throw new Error(`Invalid field ${ path }: markdown properties are not allowed in Playbooks; use structured kit blocks.`);
    }

    const type = typeof raw.type === 'string' ? raw.type.trim() : '';
    if (!type) {
      throw new Error(`Missing required field: ${ path }.type.`);
    }
    const lowerType = type.toLowerCase();
    if (PlaybookSpecValidator.MARKDOWN_BLOCK_TYPES.has(lowerType)) {
      throw new Error(`Invalid field ${ path }.type: "${ type }" is not allowed — markdown and raw text blocks are refused in Playbooks. Use structured kit blocks (heading, kpis, table, meters, gauge, callout, timeline, grid, tabs, dashboard, breakdown, bars, line, donut, funnel, stacked, bullets, heatmap).`);
    }
    if (!PlaybookSpecValidator.ALL_BLOCK_TYPES.has(type)) {
      throw new Error(`Invalid field ${ path }.type: unknown block type "${ type }".`);
    }

    if (raw.title !== undefined) this.assertCleanString(raw.title, `${ path }.title`, false);
    if (raw.subtitle !== undefined) this.assertCleanString(raw.subtitle, `${ path }.subtitle`, false);
    if (raw.span !== undefined) this.assertPositiveFiniteNumber(raw.span, `${ path }.span`);

    switch (type) {
      case 'heading':
        this.assertCleanString(raw.title, `${ path }.title`, true);
        if (raw.badge !== undefined) this.assertCleanString(raw.badge, `${ path }.badge`, false);
        if (raw.status !== undefined) this.assertBlockStatus(raw.status, `${ path }.status`);
        break;
      case 'stats':
      case 'kpis':
        this.validateKpis(raw, path);
        break;
      case 'hero':
        this.validateHero(raw, path);
        break;
      case 'callout':
        this.assertCleanString(raw.text, `${ path }.text`, true);
        break;
      case 'grid':
        this.validateGrid(raw, path, depth);
        break;
      case 'tabs':
        this.validateTabs(raw, path, depth);
        break;
      case 'dashboard':
        this.validateDashboard(raw, path);
        break;
      case 'hbars':
      case 'breakdown':
        this.validateBreakdownItems(raw.items, `${ path }.items`);
        if (raw.unit !== undefined) this.assertCleanString(raw.unit, `${ path }.unit`, false);
        break;
      case 'funnel':
        this.validateFunnel(raw, path);
        break;
      default:
        this.validateBodyBlock(type, raw, path);
        break;
    }

    return raw;
  }

  private validateBodyBlock(type: string, raw: Record<string, unknown>, path: string): void {
    switch (type) {
      case 'line':
      case 'area':
        this.validateSeriesChart(raw, path, true);
        break;
      case 'bars':
        this.validateSeriesChart(raw, path, false);
        break;
      case 'stacked':
        this.validateStacked(raw, path);
        break;
      case 'donut':
        this.validateDonut(raw, path);
        break;
      case 'meters':
        this.validateMeters(raw, path);
        break;
      case 'gauge':
        this.validateGauge(raw, path);
        break;
      case 'heatmap':
        this.validateHeatmap(raw, path);
        break;
      case 'table':
        this.validateTable(raw, path);
        break;
      case 'timeline':
        this.validateTimeline(raw, path);
        break;
      case 'bullets':
        this.validateBullets(raw, path);
        break;
      default:
        throw new Error(`Invalid field ${ path }.type: unsupported chart body "${ type }".`);
    }
  }

  private validateKpis(raw: Record<string, unknown>, path: string): void {
    const items = this.requireNonEmptyArray(raw.items, `${ path }.items`);
    items.forEach((item, index) => {
      const itemPath = `${ path }.items[${ index }]`;
      const record = this.requirePlainObject(item, itemPath);
      this.assertCleanString(record.label, `${ itemPath }.label`, true);
      this.assertScalarValue(record.value, `${ itemPath }.value`);
      if (record.period !== undefined) this.assertCleanString(record.period, `${ itemPath }.period`, false);
      if (typeof record.delta === 'string') this.assertNoMarkdown(record.delta, `${ itemPath }.delta`);
      if (record.spark !== undefined) this.assertNumberArray(record.spark, `${ itemPath }.spark`, 1);
    });
  }

  private validateHero(raw: Record<string, unknown>, path: string): void {
    this.assertCleanString(raw.label, `${ path }.label`, true);
    this.assertScalarValue(raw.value, `${ path }.value`);
    if (raw.period !== undefined) this.assertCleanString(raw.period, `${ path }.period`, false);
    if (raw.meta !== undefined) this.assertCleanString(raw.meta, `${ path }.meta`, false);
    if (raw.note !== undefined) this.assertCleanString(raw.note, `${ path }.note`, false);
    if (typeof raw.delta === 'string') this.assertNoMarkdown(raw.delta, `${ path }.delta`);
    if (raw.trend !== undefined) {
      const trend = this.requirePlainObject(raw.trend, `${ path }.trend`);
      const values = this.assertNumberArray(trend.values, `${ path }.trend.values`, 1);
      if (trend.x !== undefined) {
        const x = this.requireNonEmptyArray(trend.x, `${ path }.trend.x`);
        if (x.length !== values.length) {
          throw new Error(`Invalid field ${ path }.trend.x: length (${ x.length }) must match trend.values length (${ values.length }).`);
        }
        x.forEach((entry, index) => this.assertCleanScalarLabel(entry, `${ path }.trend.x[${ index }]`));
      }
    }
  }

  private validateGrid(raw: Record<string, unknown>, path: string, depth: number): void {
    if (raw.min !== undefined) this.assertPositiveFiniteNumber(raw.min, `${ path }.min`);
    const items = this.requireNonEmptyArray(raw.items, `${ path }.items`);
    items.forEach((item, index) => this.validateBlock(item, `${ path }.items[${ index }]`, depth + 1));
  }

  private validateTabs(raw: Record<string, unknown>, path: string, depth: number): void {
    const tabs = this.requireNonEmptyArray(raw.tabs, `${ path }.tabs`);
    if (tabs.length > 6) {
      throw new Error(`Invalid field ${ path }.tabs: at most 6 tabs are supported.`);
    }
    tabs.forEach((tab, index) => {
      const tabPath = `${ path }.tabs[${ index }]`;
      const record = this.requirePlainObject(tab, tabPath);
      this.assertCleanString(record.label, `${ tabPath }.label`, true);
      if (record.subtitle !== undefined) this.assertCleanString(record.subtitle, `${ tabPath }.subtitle`, false);
      if (record.blocks !== undefined) {
        const nested = this.requireNonEmptyArray(record.blocks, `${ tabPath }.blocks`);
        nested.forEach((child, childIndex) => this.validateBlock(child, `${ tabPath }.blocks[${ childIndex }]`, depth + 1));
      } else {
        const chartType = typeof record.type === 'string' ? record.type.trim() : typeof raw.chart === 'string' ? raw.chart.trim() : '';
        if (!chartType) {
          throw new Error(`Missing required field: ${ tabPath }.blocks or ${ tabPath }.type (or ${ path }.chart).`);
        }
        if (PlaybookSpecValidator.MARKDOWN_BLOCK_TYPES.has(chartType.toLowerCase())) {
          throw new Error(`Invalid field ${ tabPath }.type: "${ chartType }" is not allowed — markdown blocks are refused in Playbooks.`);
        }
        if (!PlaybookSpecValidator.BODY_BLOCK_TYPES.has(chartType)) {
          throw new Error(`Invalid field ${ tabPath }.type: unknown chart body type "${ chartType }".`);
        }
        this.validateBodyBlock(chartType, record, tabPath);
      }
    });
  }

  private validateDashboard(raw: Record<string, unknown>, path: string): void {
    const metrics = this.requireNonEmptyArray(raw.metrics, `${ path }.metrics`);
    if (metrics.length > 6) {
      throw new Error(`Invalid field ${ path }.metrics: at most 6 metrics are supported.`);
    }
    metrics.forEach((metric, index) => {
      const mPath = `${ path }.metrics[${ index }]`;
      const record = this.requirePlainObject(metric, mPath);
      this.assertCleanString(record.label, `${ mPath }.label`, true);
    });

    const ranges = this.requireNonEmptyArray(raw.ranges, `${ path }.ranges`);
    if (ranges.length > 6) {
      throw new Error(`Invalid field ${ path }.ranges: at most 6 ranges are supported.`);
    }
    ranges.forEach((range, rangeIndex) => {
      const rPath = `${ path }.ranges[${ rangeIndex }]`;
      const record = this.requirePlainObject(range, rPath);
      this.assertCleanString(record.label, `${ rPath }.label`, true);
      if (record.subtitle !== undefined) this.assertCleanString(record.subtitle, `${ rPath }.subtitle`, false);
      const x = this.requireNonEmptyArray(record.x, `${ rPath }.x`);
      x.forEach((label, xi) => this.assertCleanScalarLabel(label, `${ rPath }.x[${ xi }]`));

      const rangeMetrics = this.requireNonEmptyArray(record.metrics, `${ rPath }.metrics`);
      if (rangeMetrics.length !== metrics.length) {
        throw new Error(`Invalid field ${ rPath }.metrics: length (${ rangeMetrics.length }) must match ${ path }.metrics length (${ metrics.length }).`);
      }
      rangeMetrics.forEach((entry, mi) => {
        const entryPath = `${ rPath }.metrics[${ mi }]`;
        const metricRecord = this.requirePlainObject(entry, entryPath);
        this.assertScalarValue(metricRecord.value, `${ entryPath }.value`);
        if (typeof metricRecord.delta === 'string') this.assertNoMarkdown(metricRecord.delta, `${ entryPath }.delta`);
        const series = this.assertNumberArray(metricRecord.series, `${ entryPath }.series`, x.length, x.length);
        if (series.length !== x.length) {
          throw new Error(`Invalid field ${ entryPath }.series: length must match ${ rPath }.x length (${ x.length }).`);
        }
        if (metricRecord.previous !== undefined && metricRecord.previous !== null) {
          this.assertNumberArray(metricRecord.previous, `${ entryPath }.previous`, x.length, x.length);
        }
      });

      if (record.breakdowns !== undefined) {
        if (!Array.isArray(record.breakdowns)) {
          throw new Error(`Invalid field ${ rPath }.breakdowns: expected an array.`);
        }
        record.breakdowns.forEach((bd, bi) => {
          const bdPath = `${ rPath }.breakdowns[${ bi }]`;
          const bdRecord = this.requirePlainObject(bd, bdPath);
          if (bdRecord.title !== undefined) this.assertCleanString(bdRecord.title, `${ bdPath }.title`, false);
          if (bdRecord.unit !== undefined) this.assertCleanString(bdRecord.unit, `${ bdPath }.unit`, false);
          this.validateBreakdownItems(bdRecord.items, `${ bdPath }.items`);
        });
      }
    });
  }

  private validateBreakdownItems(rawItems: unknown, path: string): void {
    const items = this.requireNonEmptyArray(rawItems, path);
    items.forEach((item, index) => {
      const itemPath = `${ path }[${ index }]`;
      const record = this.requirePlainObject(item, itemPath);
      this.assertCleanString(record.label, `${ itemPath }.label`, true);
      this.assertFiniteNumber(record.value, `${ itemPath }.value`);
      if (record.note !== undefined) this.assertCleanString(record.note, `${ itemPath }.note`, false);
    });
  }

  private validateFunnel(raw: Record<string, unknown>, path: string): void {
    const steps = this.requireNonEmptyArray(raw.steps, `${ path }.steps`);
    if (raw.unit !== undefined) this.assertCleanString(raw.unit, `${ path }.unit`, false);
    if (raw.topNote !== undefined) this.assertCleanString(raw.topNote, `${ path }.topNote`, false);
    steps.forEach((step, index) => {
      const stepPath = `${ path }.steps[${ index }]`;
      const record = this.requirePlainObject(step, stepPath);
      this.assertCleanString(record.label, `${ stepPath }.label`, true);
      this.assertFiniteNumber(record.value, `${ stepPath }.value`);
    });
  }

  private validateSeriesChart(raw: Record<string, unknown>, path: string, allowPrevious: boolean): void {
    const x = this.requireNonEmptyArray(raw.x, `${ path }.x`);
    x.forEach((label, index) => this.assertCleanScalarLabel(label, `${ path }.x[${ index }]`));
    const series = this.requireNonEmptyArray(raw.series, `${ path }.series`);
    if (series.length > 6) {
      throw new Error(`Invalid field ${ path }.series: at most 6 series are supported.`);
    }
    series.forEach((entry, index) => {
      const sPath = `${ path }.series[${ index }]`;
      const record = this.requirePlainObject(entry, sPath);
      if (record.name !== undefined) this.assertCleanString(record.name, `${ sPath }.name`, false);
      this.assertNumberArray(record.values, `${ sPath }.values`, x.length, x.length);
    });
    if (allowPrevious && raw.previous !== undefined && raw.previous !== null) {
      const prev = this.requirePlainObject(raw.previous, `${ path }.previous`);
      if (prev.name !== undefined) this.assertCleanString(prev.name, `${ path }.previous.name`, false);
      this.assertNumberArray(prev.values, `${ path }.previous.values`, x.length, x.length);
    }
  }

  private validateStacked(raw: Record<string, unknown>, path: string): void {
    const keys = this.requireNonEmptyArray(raw.keys, `${ path }.keys`);
    if (keys.length > 6) {
      throw new Error(`Invalid field ${ path }.keys: at most 6 keys are supported.`);
    }
    keys.forEach((key, index) => this.assertCleanString(key, `${ path }.keys[${ index }]`, true));
    const rows = this.requireNonEmptyArray(raw.rows, `${ path }.rows`);
    rows.forEach((row, index) => {
      const rPath = `${ path }.rows[${ index }]`;
      const record = this.requirePlainObject(row, rPath);
      if (record.label !== undefined) this.assertCleanString(record.label, `${ rPath }.label`, false);
      this.assertNumberArray(record.values, `${ rPath }.values`, keys.length, keys.length);
    });
  }

  private validateDonut(raw: Record<string, unknown>, path: string): void {
    const items = this.requireNonEmptyArray(raw.items, `${ path }.items`);
    if (raw.centerLabel !== undefined) this.assertCleanString(raw.centerLabel, `${ path }.centerLabel`, false);
    if (raw.centerMeta !== undefined) this.assertCleanString(raw.centerMeta, `${ path }.centerMeta`, false);
    if (typeof raw.centerValue === 'string') this.assertNoMarkdown(raw.centerValue, `${ path }.centerValue`);
    items.forEach((item, index) => {
      const itemPath = `${ path }.items[${ index }]`;
      const record = this.requirePlainObject(item, itemPath);
      this.assertCleanString(record.label, `${ itemPath }.label`, true);
      const value = this.assertFiniteNumber(record.value, `${ itemPath }.value`);
      if (value < 0) throw new Error(`Invalid field ${ itemPath }.value: donut values must be non-negative.`);
    });
  }

  private validateMeters(raw: Record<string, unknown>, path: string): void {
    const items = this.requireNonEmptyArray(raw.items, `${ path }.items`);
    items.forEach((item, index) => {
      const itemPath = `${ path }.items[${ index }]`;
      const record = this.requirePlainObject(item, itemPath);
      this.assertCleanString(record.label, `${ itemPath }.label`, true);
      this.assertFiniteNumber(record.value, `${ itemPath }.value`);
      if (record.max !== undefined) this.assertPositiveFiniteNumber(record.max, `${ itemPath }.max`);
      if (record.status !== undefined) this.assertBlockStatus(record.status, `${ itemPath }.status`);
      if (record.statusLabel !== undefined) this.assertCleanString(record.statusLabel, `${ itemPath }.statusLabel`, false);
    });
  }

  private validateGauge(raw: Record<string, unknown>, path: string): void {
    this.assertFiniteNumber(raw.value, `${ path }.value`);
    const min = raw.min !== undefined ? this.assertFiniteNumber(raw.min, `${ path }.min`) : 0;
    const max = raw.max !== undefined ? this.assertFiniteNumber(raw.max, `${ path }.max`) : 100;
    if (!(max > min)) {
      throw new Error(`Invalid field ${ path }.max: max (${ max }) must be greater than min (${ min }).`);
    }
    if (raw.label !== undefined) this.assertCleanString(raw.label, `${ path }.label`, false);
    if (raw.status !== undefined) this.assertBlockStatus(raw.status, `${ path }.status`);
  }

  private validateHeatmap(raw: Record<string, unknown>, path: string): void {
    const cols = this.requireNonEmptyArray(raw.cols, `${ path }.cols`);
    cols.forEach((col, index) => this.assertCleanScalarLabel(col, `${ path }.cols[${ index }]`));
    const rows = this.requireNonEmptyArray(raw.rows, `${ path }.rows`);
    rows.forEach((row, index) => {
      const rPath = `${ path }.rows[${ index }]`;
      const record = this.requirePlainObject(row, rPath);
      this.assertCleanString(record.label, `${ rPath }.label`, true);
      this.assertNumberArray(record.values, `${ rPath }.values`, cols.length, cols.length);
    });
  }

  private validateTable(raw: Record<string, unknown>, path: string): void {
    const columns = this.requireNonEmptyArray(raw.columns, `${ path }.columns`);
    const colKeys: string[] = [];
    columns.forEach((col, index) => {
      const cPath = `${ path }.columns[${ index }]`;
      const record = this.requirePlainObject(col, cPath);
      const key = this.assertCleanString(record.key, `${ cPath }.key`, true);
      this.assertCleanString(record.label, `${ cPath }.label`, true);
      if (record.type !== undefined) {
        if (typeof record.type !== 'string' || !PlaybookSpecValidator.VALID_TABLE_COL_TYPES.has(record.type)) {
          throw new Error(`Invalid field ${ cPath }.type: "${ String(record.type) }". Must be one of: text, num, delta, bar, status.`);
        }
      }
      colKeys.push(key);
    });

    if (!Array.isArray(raw.rows)) {
      throw new Error(`Missing or invalid field: ${ path }.rows must be an array.`);
    }
    raw.rows.forEach((row, index) => {
      const rPath = `${ path }.rows[${ index }]`;
      const record = this.requirePlainObject(row, rPath);
      for (const key of colKeys) {
        const cell = record[key];
        if (typeof cell === 'string') {
          this.assertNoMarkdown(cell, `${ rPath }.${ key }`);
        }
      }
    });
  }

  private validateTimeline(raw: Record<string, unknown>, path: string): void {
    const items = this.requireNonEmptyArray(raw.items, `${ path }.items`);
    items.forEach((item, index) => {
      const itemPath = `${ path }.items[${ index }]`;
      const record = this.requirePlainObject(item, itemPath);
      this.assertCleanString(record.title, `${ itemPath }.title`, true);
      if (record.text !== undefined) this.assertCleanString(record.text, `${ itemPath }.text`, false);
      if (record.time !== undefined) this.assertCleanString(record.time, `${ itemPath }.time`, false);
      if (record.status !== undefined) this.assertBlockStatus(record.status, `${ itemPath }.status`);
    });
  }

  private validateBullets(raw: Record<string, unknown>, path: string): void {
    const items = this.requireNonEmptyArray(raw.items, `${ path }.items`);
    items.forEach((item, index) => {
      const itemPath = `${ path }.items[${ index }]`;
      const record = this.requirePlainObject(item, itemPath);
      this.assertCleanString(record.label, `${ itemPath }.label`, true);
      this.assertFiniteNumber(record.value, `${ itemPath }.value`);
      if (record.target !== undefined) this.assertFiniteNumber(record.target, `${ itemPath }.target`);
      if (record.previous !== undefined) this.assertFiniteNumber(record.previous, `${ itemPath }.previous`);
      if (record.max !== undefined) this.assertPositiveFiniteNumber(record.max, `${ itemPath }.max`);
    });
  }

  private requirePlainObject(value: unknown, path: string): Record<string, unknown> {
    if (!this.isPlainObject(value)) {
      throw new Error(`Invalid field ${ path }: expected an object.`);
    }
    return value;
  }

  private requireNonEmptyArray(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw new Error(`Missing or invalid field: ${ path } must be a non-empty array.`);
    }
    return value;
  }

  private assertCleanString(value: unknown, path: string, required: boolean): string {
    if (value === undefined || value === null) {
      if (required) throw new Error(`Missing required field: ${ path }.`);
      return '';
    }
    if (typeof value !== 'string') {
      throw new Error(`Invalid field ${ path }: expected a string.`);
    }
    if (required && !value.trim()) {
      throw new Error(`Missing required field: ${ path } must be a non-empty string.`);
    }
    this.assertNoMarkdown(value, path);
    return value;
  }

  private assertCleanScalarLabel(value: unknown, path: string): void {
    if (typeof value === 'string') {
      this.assertNoMarkdown(value, path);
      return;
    }
    if (typeof value === 'number' && Number.isFinite(value)) return;
    throw new Error(`Invalid field ${ path }: expected a string or finite number.`);
  }

  private assertScalarValue(value: unknown, path: string): void {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error(`Invalid field ${ path }: expected a finite number.`);
      return;
    }
    if (typeof value === 'string') {
      this.assertNoMarkdown(value, path);
      return;
    }
    throw new Error(`Missing or invalid field: ${ path } must be a string or finite number.`);
  }

  private assertFiniteNumber(value: unknown, path: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Missing or invalid field: ${ path } must be a finite number.`);
    }
    return value;
  }

  private assertPositiveFiniteNumber(value: unknown, path: string): number {
    const num = this.assertFiniteNumber(value, path);
    if (!(num > 0)) {
      throw new Error(`Invalid field ${ path }: must be greater than 0.`);
    }
    return num;
  }

  private assertNumberArray(value: unknown, path: string, minLength: number, exactLength?: number): number[] {
    if (!Array.isArray(value) || value.length < minLength) {
      throw new Error(`Missing or invalid field: ${ path } must be an array of at least ${ minLength } finite number(s).`);
    }
    if (exactLength !== undefined && value.length !== exactLength) {
      throw new Error(`Invalid field ${ path }: length (${ value.length }) must match expected length (${ exactLength }).`);
    }
    const out: number[] = [];
    for (let index = 0; index < value.length; index += 1) {
      out.push(this.assertFiniteNumber(value[index], `${ path }[${ index }]`));
    }
    return out;
  }

  private assertBlockStatus(value: unknown, path: string): void {
    if (typeof value !== 'string' || !PlaybookSpecValidator.VALID_BLOCK_STATUSES.has(value)) {
      throw new Error(`Invalid field ${ path }: "${ String(value) }". Must be one of: good, warn, crit, serious, info, neutral.`);
    }
  }

  private assertNoMarkdown(text: string, path: string): void {
    for (const check of PlaybookSpecValidator.MARKDOWN_CHECKS) {
      if (check.pattern.test(text)) {
        throw new Error(`Invalid field ${ path }: contains ${ check.label }; Playbooks must use structured kit blocks instead of markdown.`);
      }
    }
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}
