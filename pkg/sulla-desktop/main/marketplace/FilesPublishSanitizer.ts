// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

export interface FilesSanitizerEntry {
  relativePath: string;
  content:      Buffer;
}

export interface FilesSanitizerFinding {
  path:     string;
  rule:     string;
  reason:   string;
  encoded?: 'base64';
}

export interface FilesSanitizerFilterResult<T extends { relativePath: string }> {
  included: T[];
  excluded: string[];
}

export type FilesSanitizerScanResult =
  | { ok: true; findings: [] }
  | { ok: false; findings: FilesSanitizerFinding[] };

export interface FilesSanitizeResult<T extends FilesSanitizerEntry> {
  ok:       boolean;
  included: T[];
  excluded: string[];
  findings: FilesSanitizerFinding[];
}

export interface FilesSecretScanBudget {
  remainingBase64Chunks: number;
  remainingBase64Bytes:  number;
}

interface SecretPatternRule {
  readonly rule:    string;
  readonly reason:  string;
  readonly pattern: RegExp;
}

/**
 * Strips prohibited/ephemeral files before zipping and scans every remaining
 * non-binary entry (plus bounded printable-UTF-8 base64 payloads) for secrets,
 * credentials, and local home-directory paths (MF-5).
 *
 * Findings never include raw secret values.
 */
export class FilesPublishSanitizer {
  private static readonly AUTO_EXCLUDED_DIRS: readonly string[] = Object.freeze([
    '.git',
    'node_modules',
  ]);

  private static readonly AUTO_EXCLUDED_BASENAMES_LOWER: readonly string[] = Object.freeze([
    'data.json',
    '.ds_store',
    'thumbs.db',
  ]);

  private static readonly AUTO_EXCLUDED_EXTENSIONS_LOWER: readonly string[] = Object.freeze([
    '.db',
    '.db-wal',
    '.db-shm',
    '.db-journal',
    '.sqlite',
    '.sqlite-wal',
    '.sqlite-shm',
    '.sqlite-journal',
    '.sqlite3',
    '.sqlite3-wal',
    '.sqlite3-shm',
    '.sqlite3-journal',
    '.pem',
    '.key',
    '.p12',
    '.pfx',
  ]);

  private static readonly DB_SIDECAR_RE = /\.db(?:-(?:wal|shm|journal))?$/i;
  private static readonly SQLITE_SIDECAR_RE = /\.sqlite[^/]*$/i;
  private static readonly ALLOWED_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/;
  private static readonly DOT_ENV_RE = /^\.env(?:\..+)?$/;
  private static readonly SSH_KEY_BASENAME_RE = /^(?:id_rsa|id_ed25519)/i;

  private static readonly ALWAYS_SCAN_EXTENSIONS: readonly string[] = Object.freeze([
    '.yaml',
    '.yml',
    '.csv',
    '.json',
    '.html',
    '.htm',
    '.js',
    '.ts',
    '.css',
    '.svg',
    '.md',
    '.txt',
    '.xml',
    '.toml',
    '.ini',
    '.example',
    '.sample',
    '.template',
  ]);

  /** Linear-time media/font data URI matcher skipped during base64 scanning (image/svg+xml is never skipped). */
  private static readonly MEDIA_OR_FONT_DATA_URI_RE =
    /data:(?:(?:image\/(?!svg\+xml)|(?:font|audio|video)\/)[a-z0-9.+-]{1,64}|application\/(?:x-)?font-[a-z0-9.+-]{1,64})(?:;[a-z0-9=._-]{1,64}){0,4};base64,[A-Za-z0-9+/=]+/gi;

  /** Linear-time candidate base64 token extractor (minimum 16 chars -> >= 12 decoded bytes). */
  private static readonly BASE64_CANDIDATE_RE = /[A-Za-z0-9+/]{16,}={0,2}/g;

  private static readonly DEFAULT_MAX_BASE64_CHUNKS_PER_BUNDLE = 1024;
  private static readonly DEFAULT_MAX_BASE64_BYTES_PER_BUNDLE = 512 * 1024;
  private static readonly MAX_SINGLE_BASE64_CHUNK_CHARS = 24 * 1024;
  private static readonly MAX_GLOB_SEGMENTS = 32;

  private static readonly SECRET_RULES: readonly SecretPatternRule[] = Object.freeze([
    {
      rule:    'pem_private_key',
      reason:  'contains a PEM private key block',
      pattern: /-----BEGIN (?:[A-Z0-9 ]{0,40} )?PRIVATE KEY-----/,
    },
    {
      rule:    'anthropic_api_key',
      reason:  'contains an Anthropic API key',
      pattern: /\bsk-ant-[A-Za-z0-9_-]{10,}/,
    },
    {
      rule:    'openai_api_key',
      reason:  'contains an OpenAI API key',
      pattern: /\bsk-(?:proj-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_]{16,})/,
    },
    {
      rule:    'aws_access_key',
      reason:  'contains an AWS access key ID',
      pattern: /\bAKIA[0-9A-Z]{16}\b/,
    },
    {
      rule:    'github_token',
      reason:  'contains a GitHub personal/app token',
      pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    },
    {
      rule:    'stripe_key',
      reason:  'contains a Stripe secret key',
      pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/,
    },
    {
      rule:    'slack_token',
      reason:  'contains a Slack token',
      pattern: /\bxox[bpoa]-[A-Za-z0-9-]{10,}\b/,
    },
    {
      rule:    'twilio_key',
      reason:  'contains a Twilio API key',
      pattern: /\bSK[0-9a-f]{32}\b/,
    },
    {
      rule:    'jwt_token',
      reason:  'contains a JSON Web Token (JWT)',
      pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    },
    {
      rule:    'credential_assignment',
      reason:  'contains a hardcoded credential assignment',
      pattern: /\b(?:api_key|secret_key|client_secret|access_token|auth_token|private_key|password)['"]?\s*[:=]\s*['"][^'"\r\n]{16,}['"]/i,
    },
    {
      rule:    'local_home_path',
      reason:  'contains a local user home directory path',
      pattern: /(?:[Ff][Ii][Ll][Ee]:\/\/\/(?:Users|home)\/[^/\s"'`<>]+|\/Users\/[^/\s"'`<>]+\/|\/home\/[^/\s"'`<>]+\/|\b[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`<>]+\\{1,2})/,
    },
  ]);

  constructor(
    private readonly maxBase64ChunksPerBundle = FilesPublishSanitizer.DEFAULT_MAX_BASE64_CHUNKS_PER_BUNDLE,
    private readonly maxBase64BytesPerBundle = FilesPublishSanitizer.DEFAULT_MAX_BASE64_BYTES_PER_BUNDLE,
  ) {}

  isExcluded(relativePath: string, extraExcludes: readonly string[] = []): boolean {
    const normalized = this.normalizePosixPath(relativePath);

    if (!normalized) return true;

    const segments = normalized.split('/');

    for (let index = 0; index < segments.length - 1; index++) {
      if (FilesPublishSanitizer.AUTO_EXCLUDED_DIRS.includes(segments[index].toLowerCase())) {
        return true;
      }
    }

    const basename = segments[segments.length - 1];
    const basenameLower = basename.toLowerCase();

    if (FilesPublishSanitizer.AUTO_EXCLUDED_DIRS.includes(basenameLower)) {
      return true;
    }

    if (FilesPublishSanitizer.AUTO_EXCLUDED_BASENAMES_LOWER.includes(basenameLower)) {
      return true;
    }

    if (FilesPublishSanitizer.DOT_ENV_RE.test(basenameLower) && !FilesPublishSanitizer.ALLOWED_ENV_TEMPLATE_RE.test(basename)) {
      return true;
    }

    if (FilesPublishSanitizer.SSH_KEY_BASENAME_RE.test(basenameLower)) {
      return true;
    }

    if (FilesPublishSanitizer.DB_SIDECAR_RE.test(basenameLower) || FilesPublishSanitizer.SQLITE_SIDECAR_RE.test(basenameLower)) {
      return true;
    }

    const extLower = path.posix.extname(basenameLower);

    if (extLower && FilesPublishSanitizer.AUTO_EXCLUDED_EXTENSIONS_LOWER.includes(extLower)) {
      return true;
    }

    for (const rawGlob of extraExcludes) {
      if (typeof rawGlob !== 'string') continue;
      const trimmed = rawGlob.trim();
      const directorySubtree = trimmed.endsWith('/');
      const normalizedPattern = this.normalizePosixPath(trimmed);

      if (!normalizedPattern) continue;
      const pattern = directorySubtree ? `${ normalizedPattern }/**` : normalizedPattern;

      if (this.matchesExcludeGlob(pattern, normalized, segments, basename)) {
        return true;
      }
    }

    return false;
  }

  filterEntries<T extends { relativePath: string }>(
    entries: readonly T[],
    extraExcludes: readonly string[] = [],
  ): FilesSanitizerFilterResult<T> {
    const included: T[] = [];
    const excluded: string[] = [];

    for (const entry of entries) {
      if (this.isExcluded(entry.relativePath, extraExcludes)) {
        excluded.push(entry.relativePath);
      } else {
        included.push(entry);
      }
    }

    return { included, excluded };
  }

  scanEntry(
    relativePath: string,
    content: Buffer,
    budget: FilesSecretScanBudget = this.createBudget(),
  ): FilesSanitizerFinding[] {
    const text = this.decodeScannableText(relativePath, content);

    if (text === null) {
      return [];
    }

    const findings: FilesSanitizerFinding[] = [];
    const matchedDirectRules = new Set<string>();

    for (const rule of FilesPublishSanitizer.SECRET_RULES) {
      if (rule.pattern.test(text)) {
        matchedDirectRules.add(rule.rule);
        findings.push({
          path:   relativePath,
          rule:   rule.rule,
          reason: rule.reason,
        });
      }
    }

    const base64Findings = this.scanBase64Chunks(relativePath, text, budget, matchedDirectRules);

    findings.push(...base64Findings);

    return findings;
  }

  scanEntries(entries: readonly FilesSanitizerEntry[]): FilesSanitizerScanResult {
    const budget = this.createBudget();
    const findings: FilesSanitizerFinding[] = [];

    for (const entry of entries) {
      findings.push(...this.scanEntry(entry.relativePath, entry.content, budget));
    }

    return findings.length === 0 ? { ok: true, findings: [] } : { ok: false, findings };
  }

  sanitize<T extends FilesSanitizerEntry>(
    entries: readonly T[],
    extraExcludes: readonly string[] = [],
  ): FilesSanitizeResult<T> {
    const { included, excluded } = this.filterEntries(entries, extraExcludes);
    const scan = this.scanEntries(included);

    return {
      ok:       scan.ok,
      included,
      excluded,
      findings: scan.findings,
    };
  }

  formatFindingsError(findings: readonly FilesSanitizerFinding[]): string {
    const lines = findings.map(finding => {
      const tag = finding.encoded ? ` [${ finding.encoded }]` : '';

      return `  - ${ finding.path }: ${ finding.reason } (${ finding.rule }${ tag })`;
    });

    return `Publish blocked: detected secrets, credentials, or local home paths in ${ findings.length } check(s):\n${ lines.join('\n') }`;
  }

  createBudget(): FilesSecretScanBudget {
    return {
      remainingBase64Chunks: this.maxBase64ChunksPerBundle,
      remainingBase64Bytes:  this.maxBase64BytesPerBundle,
    };
  }

  private decodeScannableText(relativePath: string, content: Buffer): string | null {
    if (content.byteLength === 0) return '';

    const extLower = path.posix.extname(relativePath).toLowerCase();

    if (FilesPublishSanitizer.ALWAYS_SCAN_EXTENSIONS.includes(extLower)) {
      return content.toString('utf8');
    }

    if (content.includes(0)) {
      return null;
    }

    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });

      return decoder.decode(content);
    } catch {
      return null;
    }
  }

  private scanBase64Chunks(
    relativePath: string,
    text: string,
    budget: FilesSecretScanBudget,
    matchedDirectRules: ReadonlySet<string>,
  ): FilesSanitizerFinding[] {
    if (budget.remainingBase64Chunks <= 0 || budget.remainingBase64Bytes <= 0) {
      return [];
    }

    const stripped = text.replace(FilesPublishSanitizer.MEDIA_OR_FONT_DATA_URI_RE, ' ');
    const findings: FilesSanitizerFinding[] = [];
    const matchedEncodedRules = new Set<string>();
    const matcher = new RegExp(FilesPublishSanitizer.BASE64_CANDIDATE_RE.source, 'g');
    let match: RegExpExecArray | null;

    while ((match = matcher.exec(stripped)) !== null) {
      if (budget.remainingBase64Chunks <= 0 || budget.remainingBase64Bytes <= 0) {
        break;
      }

      const token = match[0];

      if (token.length > FilesPublishSanitizer.MAX_SINGLE_BASE64_CHUNK_CHARS) {
        continue;
      }

      const remainder = token.length % 4;

      if (remainder === 1) {
        continue;
      }

      const padded = remainder === 0 ? token : token + '='.repeat(4 - remainder);
      const estimatedBytes = Math.floor((padded.length * 3) / 4);

      if (estimatedBytes > budget.remainingBase64Bytes) {
        continue;
      }

      budget.remainingBase64Chunks -= 1;
      budget.remainingBase64Bytes -= estimatedBytes;

      const decoded = Buffer.from(padded, 'base64');

      if (decoded.byteLength === 0 || decoded.includes(0)) {
        continue;
      }

      const decodedText = this.decodePrintableUtf8(decoded);

      if (decodedText === null) {
        continue;
      }

      for (const rule of FilesPublishSanitizer.SECRET_RULES) {
        if (matchedDirectRules.has(rule.rule) || matchedEncodedRules.has(rule.rule)) {
          continue;
        }
        if (rule.pattern.test(decodedText)) {
          matchedEncodedRules.add(rule.rule);
          findings.push({
            path:    relativePath,
            rule:    rule.rule,
            reason:  `${ rule.reason } (base64-encoded)`,
            encoded: 'base64',
          });
        }
      }
    }

    return findings;
  }

  private decodePrintableUtf8(bytes: Buffer): string | null {
    let text: string;

    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }

    if (text.length === 0) return null;

    let printable = 0;

    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);

      if (code === 0x09 || code === 0x0A || code === 0x0D || (code >= 0x20 && code !== 0x7F)) {
        printable++;
      }
    }

    return printable / text.length >= 0.85 ? text : null;
  }

  private normalizePosixPath(value: string): string {
    return value.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').replace(/\/+$/, '');
  }

  private matchesExcludeGlob(
    pattern: string,
    normalizedPath: string,
    pathSegments: readonly string[],
    basename: string,
  ): boolean {
    if (!pattern.includes('/')) {
      return this.matchSegmentWildcard(pattern, basename) || this.matchSegmentWildcard(pattern, normalizedPath);
    }

    const patternSegments = pattern.split('/');

    if (patternSegments.length > FilesPublishSanitizer.MAX_GLOB_SEGMENTS) {
      return false;
    }

    return this.matchGlobSegments(patternSegments, pathSegments);
  }

  private matchGlobSegments(patternSegments: readonly string[], pathSegments: readonly string[]): boolean {
    const pLen = patternSegments.length;
    const sLen = pathSegments.length;
    let dp: boolean[] = new Array<boolean>(sLen + 1).fill(false);

    dp[0] = true;

    for (let pi = 0; pi < pLen; pi++) {
      const segPattern = patternSegments[pi];
      const next: boolean[] = new Array<boolean>(sLen + 1).fill(false);

      if (segPattern === '**') {
        let matchedPrefix = false;

        for (let si = 0; si <= sLen; si++) {
          if (dp[si]) matchedPrefix = true;
          next[si] = matchedPrefix;
        }
      } else {
        for (let si = 0; si < sLen; si++) {
          if (dp[si] && this.matchSegmentWildcard(segPattern, pathSegments[si])) {
            next[si + 1] = true;
          }
        }
      }

      dp = next;
    }

    return dp[sLen];
  }

  private matchSegmentWildcard(pattern: string, text: string): boolean {
    let pi = 0;
    let ti = 0;
    let starIdx = -1;
    let matchIdx = 0;

    while (ti < text.length) {
      if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
        pi++;
        ti++;
      } else if (pi < pattern.length && pattern[pi] === '*') {
        starIdx = pi;
        matchIdx = ti;
        pi++;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx++;
        ti = matchIdx;
      } else {
        return false;
      }
    }

    while (pi < pattern.length && pattern[pi] === '*') {
      pi++;
    }

    return pi === pattern.length;
  }
}
