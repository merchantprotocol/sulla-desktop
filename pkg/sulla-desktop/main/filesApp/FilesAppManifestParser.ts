// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

import yaml from 'yaml';
import { z } from 'zod';

import { FilesAppPathPolicy } from './FilesAppPathPolicy';

import {
  FILES_APP_DEFAULT_MAX_FILE_BYTES,
  FILES_APP_HARD_MAX_FILE_BYTES,
  FILES_APP_MAX_MANIFEST_BYTES,
  FILES_APP_MAX_MESSAGE_BYTES,
  FILES_APP_MAX_TURNS_PER_MINUTE,
  type FilesAppManifest,
} from '@pkg/shared/filesAppBridge';

export type FilesAppManifestParseResult =
  | { ok: true; manifest: FilesAppManifest; manifestSha256: string }
  | { ok: false; code: 'INVALID_MANIFEST' | 'PATH_DENIED' | 'TOO_LARGE'; error: string };

const PAGE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:html|htm)$/i;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const THREAD_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const FORBIDDEN_AGENT_ID = 'sulla-desktop';

/**
 * Parses and strictly validates `_sulla-app.yaml` manifests for Sulla Files Apps.
 * Fails closed on unknown fields, YAML aliases, oversized manifests, unsafe
 * extensions, invalid root folders, or forbidden agent bindings.
 */
export class FilesAppManifestParser {
  private readonly manifestSchema = this.createSchema();

  constructor(private readonly pathPolicy: FilesAppPathPolicy = new FilesAppPathPolicy()) {}

  parse(raw: string | Buffer, rootFolder: string): FilesAppManifestParseResult {
    const rootCheck = this.pathPolicy.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      return {
        ok:    false,
        code:  'PATH_DENIED',
        error: rootCheck.error,
      };
    }

    if (typeof raw !== 'string' && !Buffer.isBuffer(raw)) {
      return this.invalid('Manifest content must be a UTF-8 string or Buffer');
    }

    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');

    if (buf.byteLength === 0) {
      return this.invalid('Manifest cannot be empty');
    }

    if (buf.byteLength > FILES_APP_MAX_MANIFEST_BYTES) {
      return {
        ok:    false,
        code:  'TOO_LARGE',
        error: `Manifest exceeds maximum allowed size of ${ FILES_APP_MAX_MANIFEST_BYTES } bytes`,
      };
    }

    const manifestSha256 = createHash('sha256').update(buf).digest('hex');
    const text = buf.toString('utf8');

    let parsedYaml: unknown;

    try {
      parsedYaml = yaml.parse(text, { maxAliasCount: 0 });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      return this.invalid(`Invalid YAML syntax: ${ message }`);
    }

    if (!parsedYaml || typeof parsedYaml !== 'object' || Array.isArray(parsedYaml)) {
      return this.invalid('Manifest root must be a YAML mapping');
    }

    const validation = this.manifestSchema.safeParse(parsedYaml);

    if (!validation.success) {
      const firstIssue = validation.error.issues[0];
      const issuePath = firstIssue?.path.length ? `${ firstIssue.path.join('.') }: ` : '';
      const issueMessage = firstIssue?.message ?? 'Manifest validation failed';

      return this.invalid(`${ issuePath }${ issueMessage }`);
    }

    const data = validation.data;

    const filesRead = this.normalizeExtensionList(data.files.read, 'files.read');

    if (!filesRead.ok) {
      return filesRead;
    }

    const filesWrite = this.normalizeExtensionList(data.files.write, 'files.write');

    if (!filesWrite.ok) {
      return filesWrite;
    }

    const dedupedPages: string[] = [];
    const allowedPages: string[] = [data.entry];
    const seenAllowed = new Set<string>([data.entry]);

    for (const page of data.pages) {
      if (!dedupedPages.includes(page)) {
        dedupedPages.push(page);
      }

      if (!seenAllowed.has(page)) {
        seenAllowed.add(page);
        allowedPages.push(page);
      }
    }

    for (const page of allowedPages) {
      const pageCheck = this.pathPolicy.resolveAllowedPage(rootCheck.rootFolder, page, allowedPages);

      if (!pageCheck.ok) {
        return this.invalid(pageCheck.error);
      }
    }

    const manifest: FilesAppManifest = {
      version:      1,
      name:         data.name,
      description:  data.description,
      entry:        data.entry,
      pages:        dedupedPages,
      allowedPages,
      files:        {
        enabled:      data.files.enabled,
        read:         filesRead.extensions,
        write:        filesWrite.extensions,
        maxFileBytes: data.files.maxFileBytes,
      },
      chat:         {
        enabled:           data.chat.enabled,
        agentId:           data.chat.agentId ?? null,
        allowedThreadKeys: data.chat.allowedThreadKeys,
        maxTurnsPerMinute: data.chat.maxTurnsPerMinute,
        maxMessageBytes:   data.chat.maxMessageBytes,
      },
    };

    return {
      ok: true,
      manifest,
      manifestSha256,
    };
  }

  private createSchema() {
    const pageFilenameSchema = z
      .string()
      .refine((val) => PAGE_FILENAME_RE.test(val) && !val.includes('..'), {
        message: 'Must be a direct-child .html or .htm filename without ".."',
      });

    const agentIdSchema = z
      .string()
      .refine((val) => AGENT_ID_RE.test(val), {
        message: 'Must match /^[a-z0-9][a-z0-9_-]{0,63}$/',
      })
      .refine((val) => val !== FORBIDDEN_AGENT_ID, {
        message: `Agent "${ FORBIDDEN_AGENT_ID }" cannot be pinned by a Files App manifest`,
      });

    const threadKeySchema = z
      .string()
      .refine((val) => THREAD_KEY_RE.test(val), {
        message: 'Thread key must match /^[a-z0-9][a-z0-9_-]{0,47}$/',
      });

    const filesSchema = z
      .object({
        enabled:      z.boolean(),
        read:         z.array(z.string()).optional().default([]),
        write:        z.array(z.string()).optional().default([]),
        maxFileBytes: z
          .number()
          .int()
          .min(1)
          .max(FILES_APP_HARD_MAX_FILE_BYTES)
          .optional()
          .default(FILES_APP_DEFAULT_MAX_FILE_BYTES),
      })
      .strict();

    const chatSchema = z
      .object({
        enabled:           z.boolean(),
        agentId:           agentIdSchema.nullable().optional().default(null),
        allowedThreadKeys: z
          .array(threadKeySchema)
          .min(1)
          .max(20)
          .refine((keys) => new Set(keys).size === keys.length, {
            message: 'allowedThreadKeys must contain unique slugs',
          })
          .optional()
          .default(['default']),
        maxTurnsPerMinute: z
          .number()
          .int()
          .min(1)
          .max(FILES_APP_MAX_TURNS_PER_MINUTE)
          .optional()
          .default(FILES_APP_MAX_TURNS_PER_MINUTE),
        maxMessageBytes:   z
          .number()
          .int()
          .min(256)
          .max(FILES_APP_MAX_MESSAGE_BYTES)
          .optional()
          .default(FILES_APP_MAX_MESSAGE_BYTES),
      })
      .strict()
      .superRefine((chat, ctx) => {
        if (chat.enabled && !chat.agentId) {
          ctx.addIssue({
            code:    z.ZodIssueCode.custom,
            path:    ['agentId'],
            message: 'agentId is required when chat.enabled is true',
          });
        }
      });

    return z
      .object({
        version:     z.literal(1),
        name:        z
          .string()
          .transform((val) => val.trim())
          .refine((val) => val.length >= 1 && val.length <= 80 && !CONTROL_CHARS_RE.test(val), {
            message: 'Must be a trimmed string between 1 and 80 characters without control characters',
          }),
        description: z
          .string()
          .transform((val) => val.trim())
          .refine((val) => val.length <= 280, {
            message: 'Must be at most 280 characters',
          })
          .optional()
          .default(''),
        entry:       pageFilenameSchema,
        pages:       z.array(pageFilenameSchema).max(20).optional().default([]),
        files:       filesSchema.optional().default({
          enabled:      false,
          read:         [],
          write:        [],
          maxFileBytes: FILES_APP_DEFAULT_MAX_FILE_BYTES,
        }),
        chat:        chatSchema.optional().default({
          enabled:           false,
          agentId:           null,
          allowedThreadKeys: ['default'],
          maxTurnsPerMinute: FILES_APP_MAX_TURNS_PER_MINUTE,
          maxMessageBytes:   FILES_APP_MAX_MESSAGE_BYTES,
        }),
      })
      .strict();
  }

  private normalizeExtensionList(
    rawExtensions: readonly string[],
    fieldName: string,
  ): { ok: true; extensions: string[] } | { ok: false; code: 'INVALID_MANIFEST'; error: string } {
    const result: string[] = [];
    const seen = new Set<string>();

    for (const raw of rawExtensions) {
      const normalized = this.pathPolicy.normalizeExtension(raw);

      if (!normalized) {
        return this.invalid(`${ fieldName }: extension "${ raw }" is not in the safe data extension allowlist`);
      }

      if (!seen.has(normalized)) {
        seen.add(normalized);
        result.push(normalized);
      }
    }

    return { ok: true, extensions: result };
  }

  private invalid(error: string): { ok: false; code: 'INVALID_MANIFEST'; error: string } {
    return { ok: false, code: 'INVALID_MANIFEST', error };
  }
}
