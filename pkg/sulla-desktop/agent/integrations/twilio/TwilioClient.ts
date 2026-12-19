// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { configuredVaultBrokerProvider } from '../../../vault-broker';
import {
  TWILIO_ACCOUNT_ID_PATTERN,
  TWILIO_ACCOUNT_SID_PATTERN,
  TWILIO_ACTION_PATTERN,
  TWILIO_ALERT_LOG_LEVELS,
  TWILIO_APPLICATION_SID_PATTERN,
  TWILIO_CALL_SID_PATTERN,
  TWILIO_CALL_UPDATE_STATUSES,
  TWILIO_CALLBACK_METHODS,
  TWILIO_EXTENDED_DEADLINE_MS,
  TWILIO_INLINE_BASE64_MAX_BYTES,
  TWILIO_ISO_COUNTRY_PATTERN,
  TWILIO_MAX_RECORDING_BYTES,
  TWILIO_MESSAGE_SID_PATTERN,
  TWILIO_MESSAGING_SERVICE_SID_PATTERN,
  TWILIO_NUMBER_TYPES,
  TWILIO_OPERATION,
  TWILIO_PHONE_NUMBER_SID_PATTERN,
  TWILIO_RECORDING_FORMATS,
  TWILIO_RECORDING_SID_PATTERN,
  TWILIO_SUBACCOUNT_STATUSES,
  TWILIO_USAGE_SUBRESOURCES,
  TwilioEndpoints,
  type TwilioAlertLogLevel,
  type TwilioAllowedHost,
  type TwilioHttpMethod,
  type TwilioRecordingFormat,
} from './TwilioEndpoints';
import { TwilioError } from './TwilioError';
import { TwilioRawRequestEnvelope, type TwilioFlatRecord } from './TwilioRawRequestEnvelope';

import type {
  BrokerExecuteResponse,
  BrokerIntegrationMetadataResponse,
  BrokerTwilioOptions,
} from '../../../../../services/sulla-vault/src/contracts';
import type { LocalVaultBrokerClient } from '../../../vault-broker';
import type { HumanWaitScope } from '../../services/HumanWaitAwareDeadline';
import { VaultAskFirstApprovalBridge } from '../../services/VaultAskFirstApprovalBridge';
import type { VaultAskFirstExecutor } from '../../services/VaultAskFirstApprovalTypes';
import type { ToolExecutionContext } from '../../tools/executionContext';

export { TwilioError };

const SUBACCOUNT_AUTH_HINT = 'This API key type cannot manage subaccounts; use a Main API key or auth token.';
const MAX_MEDIA_URLS = 10;
const MAX_PAGE_SIZE = 1000;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const PATH_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const ALLOWED_RECORDING_CONTENT_TYPE_PATTERN = /^audio\/(?:mpeg|wav|x-wav|wave)\b|^application\/octet-stream\b/i;
const E164_PHONE_NUMBER_PATTERN = /^\+[1-9]\d{6,14}$/;
const MAX_VOICE_ALLOWED_CALLERS = 25;
const MANAGED_RECORDINGS_DIR_NAME = 'sulla-twilio-recordings';
const SULLA_FILES_ROOT = '/mnt/sulla-files';

export interface TwilioRecordingFileWriter {
  writeFile(filePath: string, data: Buffer): Promise<void>;
}

export interface TwilioRecordingDownloadResult {
  recordingSid: string;
  accountId:    string;
  accountSid:   string;
  format:       TwilioRecordingFormat;
  contentType:  string;
  byteLength:   number;
  sha256:       string;
  savedPath:    string;
  base64?:      string;
}

interface AllowedRecordingRoot {
  readonly path:          string;
  readonly isManagedRoot: boolean;
}

/** Validates and resolves local file paths for downloaded Twilio recordings. */
class TwilioRecordingPathPolicy {
  managedRecordingsRoot(): string {
    return path.resolve(path.join(os.tmpdir(), MANAGED_RECORDINGS_DIR_NAME));
  }

  resolveTargetPath(
    recordingSid: string,
    format: TwilioRecordingFormat,
    outputPath?: unknown,
    isRemoteServer = false,
  ): string {
    if (outputPath === undefined) {
      const uniqueSuffix = `${ Date.now() }-${ randomBytes(4).toString('hex') }`;
      return path.join(this.managedRecordingsRoot(), `${ recordingSid }-${ uniqueSuffix }.${ format }`);
    }
    if (isRemoteServer) {
      throw new TwilioError(
        400,
        'Remote server agents cannot specify outputPath for Twilio recording downloads. Omit outputPath to save inside the managed recordings directory.',
      );
    }
    return this.validateExplicitPath(outputPath).resolvedPath;
  }

  resolveAllowedRootForPath(filePath: string): { resolvedPath: string; root: AllowedRecordingRoot } {
    return this.validateExplicitPath(filePath);
  }

  private validateExplicitPath(outputPath: unknown): { resolvedPath: string; root: AllowedRecordingRoot } {
    if (typeof outputPath !== 'string' || !outputPath.trim()) {
      throw new TwilioError(400, 'Twilio outputPath must be a non-empty file path string.');
    }
    const raw = outputPath.trim();
    if (PATH_CONTROL_CHAR_PATTERN.test(raw) || raw.endsWith('/') || raw.endsWith('\\')) {
      throw new TwilioError(400, 'Twilio outputPath must be a valid file path without control characters.');
    }
    const segments = raw.split(/[/\\]/);
    if (segments.some(segment => segment === '..')) {
      throw new TwilioError(400, 'Twilio outputPath must not contain path traversal segments (..).');
    }
    if (!path.isAbsolute(raw)) {
      throw new TwilioError(
        400,
        'Twilio outputPath must be an absolute path inside the managed recordings directory or an existing /mnt/sulla-files directory.',
      );
    }
    const resolved = path.resolve(raw);
    for (const root of this.allowedRoots()) {
      if (this.isStrictlyInside(root.path, resolved)) {
        return { resolvedPath: resolved, root };
      }
    }
    throw new TwilioError(
      400,
      'Twilio outputPath must stay within the managed recordings directory or an existing /mnt/sulla-files directory.',
    );
  }

  private allowedRoots(): AllowedRecordingRoot[] {
    const roots: AllowedRecordingRoot[] = [];
    const seen = new Set<string>();
    const addRoot = (candidate: string, isManagedRoot: boolean) => {
      const normalized = path.resolve(candidate);
      if (seen.has(normalized)) return;
      seen.add(normalized);
      roots.push({ path: normalized, isManagedRoot });
    };

    addRoot(this.managedRecordingsRoot(), true);
    try {
      const realTmp = realpathSync(os.tmpdir());
      addRoot(path.join(realTmp, MANAGED_RECORDINGS_DIR_NAME), true);
    } catch {
      // Fall back to the lexical managed root if os.tmpdir() cannot be realpath'd.
    }

    if (this.directoryExists(SULLA_FILES_ROOT)) {
      addRoot(SULLA_FILES_ROOT, false);
      try {
        addRoot(realpathSync(SULLA_FILES_ROOT), false);
      } catch {
        // Keep the lexical /mnt/sulla-files root if realpath fails after stat.
      }
    }

    return roots;
  }

  private directoryExists(candidate: string): boolean {
    try {
      return statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  }

  private isStrictlyInside(root: string, candidate: string): boolean {
    const rel = path.relative(root, candidate);
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
  }
}

/** Default local disk writer for downloaded Twilio recordings. */
export class LocalTwilioRecordingFileWriter implements TwilioRecordingFileWriter {
  constructor(private readonly pathPolicy = new TwilioRecordingPathPolicy()) {}

  async writeFile(filePath: string, data: Buffer): Promise<void> {
    const { resolvedPath, root } = this.pathPolicy.resolveAllowedRootForPath(filePath);
    if (root.isManagedRoot) {
      await mkdir(root.path, { recursive: true, mode: 0o700 });
      const rootStats = await lstat(root.path);
      if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
        throw new TwilioError(400, 'Twilio managed recordings root must be a real directory.');
      }
    }

    let realRoot: string;
    try {
      realRoot = await realpath(root.path);
    } catch {
      throw new TwilioError(400, 'Twilio recording destination root directory is unavailable.');
    }

    const relativeTarget = path.relative(root.path, resolvedPath);
    if (!relativeTarget || relativeTarget.startsWith('..') || path.isAbsolute(relativeTarget)) {
      throw new TwilioError(400, 'Twilio outputPath resolves outside the allowed recordings directory.');
    }

    const fileName = path.basename(relativeTarget);
    if (!fileName || fileName === '.' || fileName === '..') {
      throw new TwilioError(400, 'Twilio outputPath must point to a valid filename.');
    }

    const relativeParent = path.dirname(relativeTarget);
    const parentDir = relativeParent === '.' ? realRoot : path.join(realRoot, relativeParent);

    if (relativeParent !== '.') {
      await this.assertExistingAncestorsStayWithinRoot(realRoot, relativeParent);
    }

    await mkdir(parentDir, { recursive: true });

    let realParent: string;
    try {
      realParent = await realpath(parentDir);
    } catch {
      throw new TwilioError(400, 'Twilio outputPath parent directory could not be resolved.');
    }
    if (!this.isSameOrInside(realRoot, realParent)) {
      throw new TwilioError(400, 'Twilio outputPath resolves outside the allowed recordings directory.');
    }

    const safeTargetPath = path.join(realParent, fileName);
    await this.assertTargetNotExistingOrSymlink(safeTargetPath);

    const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(safeTargetPath, flags, 0o600);
      await handle.writeFile(data);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EEXIST') {
        throw new TwilioError(409, 'Twilio outputPath already exists; refusing to overwrite an existing file.');
      }
      if (code === 'ELOOP') {
        throw new TwilioError(400, 'Twilio outputPath must not be a symbolic link.');
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  private async assertExistingAncestorsStayWithinRoot(realRoot: string, relativeParent: string): Promise<void> {
    const segments = relativeParent.split(path.sep).filter(Boolean);
    let current = realRoot;
    for (const segment of segments) {
      current = path.join(current, segment);
      try {
        const stats = await lstat(current);
        if (stats.isSymbolicLink()) {
          let resolvedLink: string;
          try {
            resolvedLink = await realpath(current);
          } catch {
            throw new TwilioError(400, 'Twilio outputPath traverses a broken or disallowed symbolic link.');
          }
          if (!this.isSameOrInside(realRoot, resolvedLink)) {
            throw new TwilioError(400, 'Twilio outputPath resolves outside the allowed recordings directory.');
          }
        }
      } catch (error) {
        if (error instanceof TwilioError) throw error;
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          return;
        }
        throw error;
      }
    }
  }

  private async assertTargetNotExistingOrSymlink(targetPath: string): Promise<void> {
    try {
      const stats = await lstat(targetPath);
      if (stats.isSymbolicLink()) {
        throw new TwilioError(400, 'Twilio outputPath must not be a symbolic link.');
      }
      throw new TwilioError(409, 'Twilio outputPath already exists; refusing to overwrite an existing file.');
    } catch (error) {
      if (error instanceof TwilioError) throw error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return;
      }
      throw error;
    }
  }

  private isSameOrInside(realRoot: string, candidate: string): boolean {
    return candidate === realRoot || candidate.startsWith(`${ realRoot }${ path.sep }`);
  }
}

export interface TwilioCaller {
  execution?:      ToolExecutionContext;
  deadlineAt?:     number;
  revalidate?:     () => Promise<ToolExecutionContext>;
  signal?:         AbortSignal;
  humanWaitScope?: HumanWaitScope;
  channel?:        string;
  toolName?:       string;
}

export interface TwilioClientPorts {
  broker:          Pick<LocalVaultBrokerClient, 'requestFor' | 'execute' | 'integrationMetadataForAgent'>;
  context:         (caller: TwilioCaller, accountId?: string) => Promise<ToolExecutionContext>;
  approvalBridge?: VaultAskFirstExecutor;
  fileWriter?:     TwilioRecordingFileWriter;
}

export type TwilioAuthMode = 'api_key' | 'auth_token' | 'none';

export interface TwilioAccountMetadata {
  accountId:              string;
  active:                 boolean;
  connected:              boolean;
  usable:                 boolean;
  account_sid?:           string;
  api_key_sid?:           string;
  friendly_name?:         string;
  default_from_number?:   string;
  voice_allowed_callers?: string[];
  voice_forward_to?:      string;
  region:                 string;
  auth_mode:              TwilioAuthMode;
  has_api_key:            boolean;
  has_auth_token:         boolean;
}

export interface TwilioConfig {
  activeAccountId?: string;
  accounts:         TwilioAccountMetadata[];
}

interface ResolvedAccountScope {
  accountId:  string;
  accountSid: string;
  basePath:   string;
  apiHost:    TwilioAllowedHost;
  account:    TwilioAccountMetadata;
}

interface BrokerCallParams {
  accountId:          string;
  action:             string;
  method:             TwilioHttpMethod;
  url:                URL;
  body?:              Record<string, unknown>;
  bodyEncoding?:      'json';
  headers?:           Record<string, string>;
  responseType?:      'json' | 'base64';
  deadlineMs?:        number;
  confirm?:           boolean;
  subaccountManaged?: boolean;
  safeDetails?:       Record<string, string>;
  caller:             TwilioCaller;
}

/** Vault-backed Twilio REST API client supporting multi-account regional resolution, recording downloads, and askFirst approvals. */
export class TwilioClient {
  private readonly endpoints = new TwilioEndpoints();
  private readonly envelope = new TwilioRawRequestEnvelope();
  private readonly recordingPaths = new TwilioRecordingPathPolicy();
  private readonly fileWriter: TwilioRecordingFileWriter;

  constructor(private readonly ports: TwilioClientPorts) {
    this.fileWriter = ports.fileWriter ?? new LocalTwilioRecordingFileWriter();
  }

  static createDesktop(approvalBridge: VaultAskFirstExecutor = VaultAskFirstApprovalBridge.createDesktop()): TwilioClient {
    const provider = configuredVaultBrokerProvider;
    return new TwilioClient({
      broker: provider.requireConfiguredCredentialBroker(),
      approvalBridge,
      context: async(caller, accountId) => {
        let execution = caller.execution;
        if (caller.revalidate) {
          execution = await caller.revalidate();
        }
        if (!execution) throw new TwilioError(403, 'This Twilio call is missing a trusted agent context.');
        const existing = execution.credential_scope;
        if (!execution.sub || !execution.agent_id?.trim() || !execution.pod_id?.trim() ||
            (existing?.integration_id && existing.integration_id !== 'twilio') ||
            (existing?.account_id && accountId && existing.account_id !== accountId) ||
            existing?.item_id || existing?.repository ||
            execution.exp <= Math.floor(Date.now() / 1_000)) {
          throw new TwilioError(403, 'This tool session is not authorized for Twilio.');
        }
        const scopedAccountId = accountId ?? existing?.account_id;
        return {
          ...execution,
          credential_scope: {
            integration_id: 'twilio',
            ...(scopedAccountId ? { account_id: scopedAccountId } : {}),
          },
        };
      },
    });
  }

  static mapConfig(data: BrokerIntegrationMetadataResponse): TwilioConfig {
    const activeAccountId = typeof data.activeAccountId === 'string' && data.activeAccountId.trim().length > 0
      ? data.activeAccountId
      : undefined;
    const accounts: TwilioAccountMetadata[] = (data.accounts ?? []).map((account) => {
      const props = account.properties ?? {};
      const hasApiKey = TwilioClient.boolFlag(props.has_api_key);
      const hasAuthToken = TwilioClient.boolFlag(props.has_auth_token);
      const authMode: TwilioAuthMode = hasApiKey ? 'api_key' : hasAuthToken ? 'auth_token' : 'none';
      const accountSid = TwilioClient.nonEmpty(props.account_sid);
      const apiKeySid = TwilioClient.nonEmpty(props.api_key_sid);
      const friendlyName = TwilioClient.nonEmpty(props.friendly_name) ??
        TwilioClient.nonEmpty(props.account_label) ??
        TwilioClient.nonEmpty(account.label);
      const defaultFromNumber = TwilioClient.nonEmpty(props.default_from_number);
      const voiceAllowedCallers = TwilioClient.parseVoiceAllowedCallers(props.voice_allowed_callers);
      const voiceForwardTo = TwilioClient.parsePhoneNumber(props.voice_forward_to);
      const region = TwilioClient.nonEmpty(props.region) ?? 'us1';
      const validAccountSid = Boolean(accountSid && TWILIO_ACCOUNT_SID_PATTERN.test(accountSid));
      const usable = props.usable === 'false'
        ? false
        : Boolean(account.connected && validAccountSid && authMode !== 'none');

      return {
        accountId:           account.accountId,
        active:              Boolean(account.active),
        connected:           Boolean(account.connected),
        usable,
        ...(accountSid ? { account_sid: accountSid } : {}),
        ...(apiKeySid ? { api_key_sid: apiKeySid } : {}),
        ...(friendlyName ? { friendly_name: friendlyName } : {}),
        ...(defaultFromNumber ? { default_from_number: defaultFromNumber } : {}),
        ...(voiceAllowedCallers ? { voice_allowed_callers: voiceAllowedCallers } : {}),
        ...(voiceForwardTo ? { voice_forward_to: voiceForwardTo } : {}),
        region,
        auth_mode:           authMode,
        has_api_key:         hasApiKey,
        has_auth_token:      hasAuthToken,
      };
    });
    return {
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
    };
  }

  static mapFailure(error: unknown): TwilioError {
    return TwilioError.fromFailure(error);
  }

  async getConfig(caller: TwilioCaller, accountId?: unknown): Promise<TwilioConfig> {
    const requestedAccountId = this.parseOptionalAccountId(accountId);
    const context = await this.ports.context(caller, requestedAccountId);
    let metadata: BrokerIntegrationMetadataResponse;
    try {
      metadata = await this.ports.broker.integrationMetadataForAgent(context, 'twilio', requestedAccountId, caller.signal);
    } catch (error) {
      throw TwilioError.fromFailure(error);
    }
    return TwilioClient.mapConfig(metadata);
  }

  async named(name: string, input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    if (!TWILIO_ACTION_PATTERN.test(name)) throw new TwilioError(404, 'Unknown Twilio tool.');
    if (name === 'get_config') return this.getConfig(caller, input.accountId);
    if (name === 'raw_request') {
      const result = await this.raw(input, caller, 'raw_request');
      return result.body ?? null;
    }
    const endpoint = this.endpoints.get(name);
    if (!endpoint) throw new TwilioError(404, 'Unknown Twilio tool.');

    switch (name) {
    case 'get_account': return this.getAccount(input, caller);
    case 'get_balance': return this.getBalance(input, caller);
    case 'list_subaccounts': return this.listSubaccounts(input, caller);
    case 'create_subaccount': return this.createSubaccount(input, caller);
    case 'update_subaccount': return this.updateSubaccount(input, caller);
    case 'list_usage': return this.listUsage(input, caller);
    case 'list_alerts': return this.listAlerts(input, caller);
    case 'list_numbers': return this.listNumbers(input, caller);
    case 'get_number': return this.getNumber(input, caller);
    case 'search_available_numbers': return this.searchAvailableNumbers(input, caller);
    case 'buy_number': return this.buyNumber(input, caller);
    case 'update_number': return this.updateNumber(input, caller);
    case 'release_number': return this.releaseNumber(input, caller);
    case 'make_call': return this.makeCall(input, caller);
    case 'list_calls': return this.listCalls(input, caller);
    case 'get_call': return this.getCall(input, caller);
    case 'update_call': return this.updateCall(input, caller);
    case 'list_recordings': return this.listRecordings(input, caller);
    case 'download_recording': return this.downloadRecording(input, caller);
    case 'send_message': return this.sendMessage(input, caller);
    case 'list_messages': return this.listMessages(input, caller);
    case 'get_message': return this.getMessage(input, caller);
    case 'list_twiml_apps': return this.listTwimlApps(input, caller);
    case 'create_twiml_app': return this.createTwimlApp(input, caller);
    case 'update_twiml_app': return this.updateTwimlApp(input, caller);
    case 'list_messaging_services': return this.listMessagingServices(input, caller);
    default: throw new TwilioError(404, 'Unknown Twilio tool.');
    }
  }

  async raw(input: Record<string, unknown>, caller: TwilioCaller, action = 'raw_request'): Promise<BrokerExecuteResponse> {
    if (!TWILIO_ACTION_PATTERN.test(action)) throw new TwilioError(400, 'Invalid Twilio action name.');
    const validated = this.envelope.validate(input, 'tool');
    const accountId = await this.resolveAccountIdOnly(caller, validated.accountId);
    return this.executeBroker({
      accountId,
      action,
      method:            validated.method,
      url:               validated.url,
      body:              validated.body,
      ...(validated.bodyEncoding === 'json' ? { bodyEncoding: 'json' as const } : {}),
      ...(validated.headers ? { headers: validated.headers } : {}),
      confirm:           validated.confirm,
      subaccountManaged: this.envelope.isSubaccountManagementPath(validated.method, validated.path),
      caller,
    });
  }

  private async getAccount(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }.json`);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'get_account', method: 'GET', url, caller })).body;
  }

  private async getBalance(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Balance.json`);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'get_balance', method: 'GET', url, caller })).body;
  }

  private async listSubaccounts(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const { accountId, account } = await this.resolveAccountMetadata(caller, input.accountId);
    const apiHost = this.resolveRegionalHost('api', account?.region);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, '/2010-04-01/Accounts', apiHost);
    } else {
      const query: TwilioFlatRecord = {};
      const friendlyName = this.optionalString(input.friendlyName, 'friendlyName');
      if (friendlyName !== undefined) query.FriendlyName = friendlyName;
      if (input.status !== undefined) {
        query.Status = this.requireEnumCaseInsensitive(input.status, TWILIO_SUBACCOUNT_STATUSES, 'status');
      }
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(apiHost, '/2010-04-01/Accounts.json', query);
    }
    return (await this.executeBroker({
      accountId,
      action:            'list_subaccounts',
      method:            'GET',
      url,
      subaccountManaged: true,
      caller,
    })).body;
  }

  private async createSubaccount(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const { accountId, account } = await this.resolveAccountMetadata(caller, input.accountId);
    const apiHost = this.resolveRegionalHost('api', account?.region);
    const body: TwilioFlatRecord = {};
    const friendlyName = this.optionalString(input.friendlyName, 'friendlyName');
    if (friendlyName !== undefined) body.FriendlyName = friendlyName;
    const url = this.envelope.buildUrl(apiHost, '/2010-04-01/Accounts.json');
    return (await this.executeBroker({
      accountId,
      action:            'create_subaccount',
      method:            'POST',
      url,
      body,
      subaccountManaged: true,
      caller,
    })).body;
  }

  private async updateSubaccount(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const subaccountSid = this.requireSid(input.subaccountSid, TWILIO_ACCOUNT_SID_PATTERN, 'subaccountSid', 'AC...');
    const body: TwilioFlatRecord = {};
    const friendlyName = this.optionalString(input.friendlyName, 'friendlyName');
    if (friendlyName !== undefined) body.FriendlyName = friendlyName;
    let closing = false;
    if (input.status !== undefined) {
      const status = this.requireEnumCaseInsensitive(input.status, TWILIO_SUBACCOUNT_STATUSES, 'status');
      body.Status = status;
      closing = /^closed$/i.test(status);
    }
    if (Object.keys(body).length === 0) {
      throw new TwilioError(400, 'Provide friendlyName and/or status to update a Twilio subaccount.');
    }
    if (closing && input.confirm !== true) {
      throw new TwilioError(400, 'Closing a Twilio subaccount is permanent and requires raw JSON boolean confirm: true.');
    }
    const { accountId, account } = await this.resolveAccountMetadata(caller, input.accountId);
    const apiHost = this.resolveRegionalHost('api', account?.region);
    const url = this.envelope.buildUrl(apiHost, `/2010-04-01/Accounts/${ subaccountSid }.json`);
    return (await this.executeBroker({
      accountId,
      action:            'update_subaccount',
      method:            'POST',
      url,
      body,
      confirm:           input.confirm === true,
      subaccountManaged: true,
      safeDetails:       { subaccountSid, ...(body.Status ? { status: String(body.Status) } : {}) },
      caller,
    })).body;
  }

  private async listUsage(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, `${ scope.basePath }/`, scope.apiHost);
    } else {
      let pathName = `${ scope.basePath }/Usage/Records.json`;
      if (input.subresource !== undefined) {
        const subresource = this.requireEnum(input.subresource, TWILIO_USAGE_SUBRESOURCES, 'subresource');
        pathName = `${ scope.basePath }/Usage/Records/${ subresource }.json`;
      }
      const query: TwilioFlatRecord = {};
      const category = this.optionalString(input.category, 'category');
      if (category !== undefined) query.Category = category;
      const startDate = this.optionalString(input.startDate, 'startDate');
      if (startDate !== undefined) query.StartDate = startDate;
      const endDate = this.optionalString(input.endDate, 'endDate');
      if (endDate !== undefined) query.EndDate = endDate;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(scope.apiHost, pathName, query);
    }
    return (await this.executeBroker({
      accountId:  scope.accountId,
      action:     'list_usage',
      method:     'GET',
      url,
      deadlineMs: TWILIO_EXTENDED_DEADLINE_MS,
      caller,
    })).body;
  }

  private async listAlerts(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    this.assertNoRemovedAlertParams(input);
    const { accountId, account } = await this.resolveAccountMetadata(caller, input.accountId);
    const monitorHost = this.resolveRegionalHost('monitor', account?.region);
    let url: URL;
    if (input.pageUrl !== undefined) {
      url = this.envelope.validateVersionedPageUrl(input.pageUrl, monitorHost, '/v1/Alerts');
    } else {
      const query: TwilioFlatRecord = {};
      const logLevel = this.resolveAlertLogLevel(input);
      if (logLevel !== undefined) query.LogLevel = logLevel;
      const startDate = this.resolveAlertDateBound(input.startDate, 'startDate', input.messageDateAfter, 'messageDateAfter');
      if (startDate !== undefined) query.StartDate = startDate;
      const endDate = this.resolveAlertDateBound(input.endDate, 'endDate', input.messageDateBefore, 'messageDateBefore');
      if (endDate !== undefined) query.EndDate = endDate;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      const pageToken = this.optionalString(input.pageToken, 'pageToken');
      if (pageToken !== undefined) query.PageToken = pageToken;
      url = this.envelope.buildUrl(monitorHost, '/v1/Alerts', query);
    }
    return (await this.executeBroker({ accountId, action: 'list_alerts', method: 'GET', url, caller })).body;
  }

  private async listNumbers(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, `${ scope.basePath }/`, scope.apiHost);
    } else {
      const query: TwilioFlatRecord = {};
      const phoneNumber = this.optionalString(input.phoneNumber, 'phoneNumber');
      if (phoneNumber !== undefined) query.PhoneNumber = phoneNumber;
      const friendlyName = this.optionalString(input.friendlyName, 'friendlyName');
      if (friendlyName !== undefined) query.FriendlyName = friendlyName;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/IncomingPhoneNumbers.json`, query);
    }
    return (await this.executeBroker({ accountId: scope.accountId, action: 'list_numbers', method: 'GET', url, caller })).body;
  }

  private async getNumber(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const phoneNumberSid = this.requireSid(input.phoneNumberSid, TWILIO_PHONE_NUMBER_SID_PATTERN, 'phoneNumberSid', 'PN...');
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/IncomingPhoneNumbers/${ phoneNumberSid }.json`);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'get_number', method: 'GET', url, caller })).body;
  }

  private async searchAvailableNumbers(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const isoCountry = input.isoCountry === undefined ? 'US' : input.isoCountry;
    if (typeof isoCountry !== 'string' || !TWILIO_ISO_COUNTRY_PATTERN.test(isoCountry)) {
      throw new TwilioError(400, 'Twilio isoCountry must be a 2-letter uppercase ISO country code (e.g. US).');
    }
    const numberType = input.type === undefined ? 'Local' : this.requireEnum(input.type, TWILIO_NUMBER_TYPES, 'type');
    const scope = await this.resolveAccountScope(caller, input);
    const query: TwilioFlatRecord = {};
    const areaCode = this.optionalString(input.areaCode, 'areaCode');
    if (areaCode !== undefined) query.AreaCode = areaCode;
    const contains = this.optionalString(input.contains, 'contains');
    if (contains !== undefined) query.Contains = contains;
    const smsEnabled = this.optionalBoolean(input.smsEnabled, 'smsEnabled');
    if (smsEnabled !== undefined) query.SmsEnabled = smsEnabled;
    const voiceEnabled = this.optionalBoolean(input.voiceEnabled, 'voiceEnabled');
    if (voiceEnabled !== undefined) query.VoiceEnabled = voiceEnabled;
    const mmsEnabled = this.optionalBoolean(input.mmsEnabled, 'mmsEnabled');
    if (mmsEnabled !== undefined) query.MmsEnabled = mmsEnabled;
    const inRegion = this.optionalString(input.inRegion, 'inRegion');
    if (inRegion !== undefined) query.InRegion = inRegion;
    const inLocality = this.optionalString(input.inLocality, 'inLocality');
    if (inLocality !== undefined) query.InLocality = inLocality;
    const pageSize = this.optionalPageSize(input.pageSize);
    if (pageSize !== undefined) query.PageSize = pageSize;
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/AvailablePhoneNumbers/${ isoCountry }/${ numberType }.json`, query);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'search_available_numbers', method: 'GET', url, caller })).body;
  }

  private async buyNumber(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    if (input.confirm !== true) {
      throw new TwilioError(400, 'Purchasing a Twilio phone number is chargeable and requires raw JSON boolean confirm: true.');
    }
    const body: TwilioFlatRecord = {};
    const phoneNumber = this.optionalString(input.phoneNumber, 'phoneNumber');
    if (phoneNumber !== undefined) body.PhoneNumber = phoneNumber;
    const areaCode = this.optionalString(input.areaCode, 'areaCode');
    if (areaCode !== undefined) body.AreaCode = areaCode;
    if (phoneNumber === undefined && areaCode === undefined) {
      throw new TwilioError(400, 'Provide phoneNumber or areaCode to purchase a Twilio phone number.');
    }
    this.assignNumberConfigFields(input, body);
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/IncomingPhoneNumbers.json`);
    return (await this.executeBroker({
      accountId:   scope.accountId,
      action:      'buy_number',
      method:      'POST',
      url,
      body,
      confirm:     true,
      safeDetails: {
        ...(phoneNumber ? { phoneNumber } : {}),
        ...(areaCode ? { areaCode } : {}),
      },
      caller,
    })).body;
  }

  private async updateNumber(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const phoneNumberSid = this.requireSid(input.phoneNumberSid, TWILIO_PHONE_NUMBER_SID_PATTERN, 'phoneNumberSid', 'PN...');
    const body: TwilioFlatRecord = {};
    this.assignNumberConfigFields(input, body);

    const transferParam = this.resolveTransferAccountSid(input);
    if (transferParam !== undefined) {
      if (input.confirm !== true) {
        throw new TwilioError(400, 'Transferring a Twilio phone number to another account requires raw JSON boolean confirm: true.');
      }
      body.AccountSid = transferParam;
    }

    if (Object.keys(body).length === 0) {
      throw new TwilioError(400, 'Provide at least one field to update on the Twilio phone number.');
    }

    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/IncomingPhoneNumbers/${ phoneNumberSid }.json`);
    return (await this.executeBroker({
      accountId:   scope.accountId,
      action:      'update_number',
      method:      'POST',
      url,
      body,
      confirm:     input.confirm === true,
      safeDetails: { phoneNumberSid, ...(transferParam ? { targetAccountSid: transferParam } : {}) },
      caller,
    })).body;
  }

  private async releaseNumber(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    if (input.confirm !== true) {
      throw new TwilioError(400, 'Releasing a Twilio phone number is permanent and requires raw JSON boolean confirm: true.');
    }
    const phoneNumberSid = this.requireSid(input.phoneNumberSid, TWILIO_PHONE_NUMBER_SID_PATTERN, 'phoneNumberSid', 'PN...');
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/IncomingPhoneNumbers/${ phoneNumberSid }.json`);
    const response = await this.executeBroker({
      accountId:   scope.accountId,
      action:      'release_number',
      method:      'DELETE',
      url,
      confirm:     true,
      safeDetails: { phoneNumberSid },
      caller,
    });
    if (response.status === 204 || response.body === null || response.body === undefined || response.body === '') {
      return { released: true, phoneNumberSid, status: response.status };
    }
    return response.body;
  }

  private async makeCall(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const to = this.requireNonEmptyString(input.to, 'to');
    const urlParam = this.optionalString(input.url, 'url');
    const twiml = this.optionalString(input.twiml, 'twiml');
    const applicationSid = input.applicationSid !== undefined
      ? this.requireSid(input.applicationSid, TWILIO_APPLICATION_SID_PATTERN, 'applicationSid', 'AP...')
      : undefined;
    if (urlParam === undefined && twiml === undefined && applicationSid === undefined) {
      throw new TwilioError(400, 'Provide one of url, twiml, or applicationSid to initiate a Twilio call.');
    }
    const scope = await this.resolveAccountScope(caller, input);
    const from = this.optionalString(input.from, 'from') ?? scope.account.default_from_number?.trim();
    if (!from) {
      throw new TwilioError(400, 'Twilio make_call requires "from" because default_from_number is not set on this account.');
    }
    const body: TwilioFlatRecord = { To: to, From: from };
    if (urlParam !== undefined) body.Url = urlParam;
    if (twiml !== undefined) body.Twiml = twiml;
    if (applicationSid !== undefined) body.ApplicationSid = applicationSid;
    if (input.method !== undefined) {
      body.Method = this.requireEnumCaseInsensitive(input.method, TWILIO_CALLBACK_METHODS, 'method').toUpperCase();
    }
    const statusCallback = this.optionalString(input.statusCallback, 'statusCallback');
    if (statusCallback !== undefined) body.StatusCallback = statusCallback;
    if (input.statusCallbackEvent !== undefined) {
      body.StatusCallbackEvent = this.parseStringOrArray(input.statusCallbackEvent, 'statusCallbackEvent');
    }
    const record = this.optionalBoolean(input.record, 'record');
    if (record !== undefined) body.Record = record;
    const machineDetection = this.optionalString(input.machineDetection, 'machineDetection');
    if (machineDetection !== undefined) body.MachineDetection = machineDetection;
    if (input.timeout !== undefined) {
      if (typeof input.timeout !== 'number' || !Number.isSafeInteger(input.timeout) || input.timeout < 1 || input.timeout > 600) {
        throw new TwilioError(400, 'Twilio call timeout must be an integer between 1 and 600 seconds.');
      }
      body.Timeout = input.timeout;
    }
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Calls.json`);
    return (await this.executeBroker({
      accountId:   scope.accountId,
      action:      'make_call',
      method:      'POST',
      url,
      body,
      safeDetails: { to, from },
      caller,
    })).body;
  }

  private async listCalls(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, `${ scope.basePath }/`, scope.apiHost);
    } else {
      const query: TwilioFlatRecord = {};
      const to = this.optionalString(input.to, 'to');
      if (to !== undefined) query.To = to;
      const from = this.optionalString(input.from, 'from');
      if (from !== undefined) query.From = from;
      const status = this.optionalString(input.status, 'status');
      if (status !== undefined) query.Status = status;
      const after = this.optionalString(input.startTimeAfter, 'startTimeAfter');
      if (after !== undefined) query['StartTime>'] = after;
      const before = this.optionalString(input.startTimeBefore, 'startTimeBefore');
      if (before !== undefined) query['StartTime<'] = before;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Calls.json`, query);
    }
    return (await this.executeBroker({ accountId: scope.accountId, action: 'list_calls', method: 'GET', url, caller })).body;
  }

  private async getCall(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const callSid = this.requireSid(input.callSid, TWILIO_CALL_SID_PATTERN, 'callSid', 'CA...');
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Calls/${ callSid }.json`);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'get_call', method: 'GET', url, caller })).body;
  }

  private async updateCall(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const callSid = this.requireSid(input.callSid, TWILIO_CALL_SID_PATTERN, 'callSid', 'CA...');
    const body: TwilioFlatRecord = {};
    if (input.status !== undefined) {
      body.Status = this.requireEnumCaseInsensitive(input.status, TWILIO_CALL_UPDATE_STATUSES, 'status');
    }
    const urlParam = this.optionalString(input.url, 'url');
    if (urlParam !== undefined) body.Url = urlParam;
    const twiml = this.optionalString(input.twiml, 'twiml');
    if (twiml !== undefined) body.Twiml = twiml;
    if (input.method !== undefined) {
      body.Method = this.requireEnumCaseInsensitive(input.method, TWILIO_CALLBACK_METHODS, 'method').toUpperCase();
    }
    if (body.Status === undefined && body.Url === undefined && body.Twiml === undefined) {
      throw new TwilioError(400, 'Provide status (canceled or completed), url, or twiml to update a Twilio call.');
    }
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Calls/${ callSid }.json`);
    return (await this.executeBroker({
      accountId:   scope.accountId,
      action:      'update_call',
      method:      'POST',
      url,
      body,
      safeDetails: { callSid, ...(body.Status ? { status: String(body.Status) } : {}) },
      caller,
    })).body;
  }

  private async listRecordings(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, `${ scope.basePath }/`, scope.apiHost);
    } else {
      const query: TwilioFlatRecord = {};
      if (input.callSid !== undefined) {
        query.CallSid = this.requireSid(input.callSid, TWILIO_CALL_SID_PATTERN, 'callSid', 'CA...');
      }
      const after = this.optionalString(input.dateCreatedAfter, 'dateCreatedAfter');
      if (after !== undefined) query['DateCreated>'] = after;
      const before = this.optionalString(input.dateCreatedBefore, 'dateCreatedBefore');
      if (before !== undefined) query['DateCreated<'] = before;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Recordings.json`, query);
    }
    return (await this.executeBroker({ accountId: scope.accountId, action: 'list_recordings', method: 'GET', url, caller })).body;
  }

  private async downloadRecording(input: Record<string, unknown>, caller: TwilioCaller): Promise<TwilioRecordingDownloadResult> {
    const recordingSid = this.requireSid(input.recordingSid, TWILIO_RECORDING_SID_PATTERN, 'recordingSid', 'RE...');
    const format: TwilioRecordingFormat = input.format === undefined
      ? 'mp3'
      : this.requireEnumCaseInsensitive(input.format, TWILIO_RECORDING_FORMATS, 'format');
    const includeBase64 = this.optionalBoolean(input.includeBase64, 'includeBase64');
    const savedPath = this.recordingPaths.resolveTargetPath(
      recordingSid,
      format,
      input.outputPath,
      caller.execution?.on_server === true,
    );
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Recordings/${ recordingSid }.${ format }`);
    const response = await this.executeBroker({
      accountId:    scope.accountId,
      action:       'download_recording',
      method:       'GET',
      url,
      responseType: 'base64',
      deadlineMs:   TWILIO_EXTENDED_DEADLINE_MS,
      safeDetails:  { recordingSid, format },
      caller,
    });
    const responseContentType = this.headerValue(response.headers, 'content-type');
    if (!responseContentType || !ALLOWED_RECORDING_CONTENT_TYPE_PATTERN.test(responseContentType)) {
      throw new TwilioError(502, 'Twilio recording download returned an unexpected Content-Type.');
    }
    if (typeof response.body !== 'string') {
      throw new TwilioError(502, 'Twilio recording download did not return base64 audio data.');
    }
    const compact = response.body.replace(/\s+/g, '');
    if (compact.length > Math.ceil(TWILIO_MAX_RECORDING_BYTES / 3) * 4) {
      throw new TwilioError(413, 'Twilio recording exceeds the 25 MiB download limit.');
    }
    if (!BASE64_PATTERN.test(compact)) {
      throw new TwilioError(502, 'Twilio recording download returned malformed base64 audio data.');
    }
    const buffer = Buffer.from(compact, 'base64');
    if (buffer.byteLength > TWILIO_MAX_RECORDING_BYTES) {
      throw new TwilioError(413, 'Twilio recording exceeds the 25 MiB download limit.');
    }
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const contentType = responseContentType;
    try {
      await this.fileWriter.writeFile(savedPath, buffer);
    } catch (error) {
      if (error instanceof TwilioError) throw error;
      throw new TwilioError(500, 'Failed to save downloaded Twilio recording to the requested outputPath.');
    }
    const shouldReturnBase64 = includeBase64 === true ||
      (includeBase64 !== false && input.outputPath === undefined && buffer.byteLength <= TWILIO_INLINE_BASE64_MAX_BYTES);
    return {
      recordingSid,
      accountId:  scope.accountId,
      accountSid: scope.accountSid,
      format,
      contentType,
      byteLength: buffer.byteLength,
      sha256,
      savedPath,
      ...(shouldReturnBase64 ? { base64: buffer.toString('base64') } : {}),
    };
  }

  private async sendMessage(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const to = this.requireNonEmptyString(input.to, 'to');
    const explicitFrom = this.optionalString(input.from, 'from');
    const messagingServiceSid = input.messagingServiceSid !== undefined
      ? this.requireSid(input.messagingServiceSid, TWILIO_MESSAGING_SERVICE_SID_PATTERN, 'messagingServiceSid', 'MG...')
      : undefined;
    const messageBody = this.optionalString(input.body, 'body');
    const mediaUrls = input.mediaUrl !== undefined ? this.parseMediaUrls(input.mediaUrl) : undefined;
    if (messageBody === undefined && !mediaUrls?.length) {
      throw new TwilioError(400, 'Provide body and/or mediaUrl to send a Twilio message.');
    }

    const scope = await this.resolveAccountScope(caller, input);
    const body: TwilioFlatRecord = { To: to };
    let effectiveFrom = explicitFrom;
    if (explicitFrom !== undefined) {
      body.From = explicitFrom;
    }
    if (messagingServiceSid !== undefined) {
      body.MessagingServiceSid = messagingServiceSid;
    }
    if (explicitFrom === undefined && messagingServiceSid === undefined) {
      const fallbackFrom = scope.account.default_from_number?.trim();
      if (!fallbackFrom) {
        throw new TwilioError(400, 'Twilio send_message requires "from" or "messagingServiceSid" because default_from_number is not set on this account.');
      }
      body.From = fallbackFrom;
      effectiveFrom = fallbackFrom;
    }
    if (messageBody !== undefined) body.Body = messageBody;
    if (mediaUrls?.length) body.MediaUrl = mediaUrls;
    const statusCallback = this.optionalString(input.statusCallback, 'statusCallback');
    if (statusCallback !== undefined) body.StatusCallback = statusCallback;

    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Messages.json`);
    return (await this.executeBroker({
      accountId:   scope.accountId,
      action:      'send_message',
      method:      'POST',
      url,
      body,
      safeDetails: {
        to,
        ...(effectiveFrom ? { from: effectiveFrom } : {}),
        ...(messagingServiceSid ? { messagingServiceSid } : {}),
      },
      caller,
    })).body;
  }

  private async listMessages(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, `${ scope.basePath }/`, scope.apiHost);
    } else {
      const query: TwilioFlatRecord = {};
      const to = this.optionalString(input.to, 'to');
      if (to !== undefined) query.To = to;
      const from = this.optionalString(input.from, 'from');
      if (from !== undefined) query.From = from;
      const after = this.optionalString(input.dateSentAfter, 'dateSentAfter');
      if (after !== undefined) query['DateSent>'] = after;
      const before = this.optionalString(input.dateSentBefore, 'dateSentBefore');
      if (before !== undefined) query['DateSent<'] = before;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Messages.json`, query);
    }
    return (await this.executeBroker({ accountId: scope.accountId, action: 'list_messages', method: 'GET', url, caller })).body;
  }

  private async getMessage(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const messageSid = this.requireSid(input.messageSid, TWILIO_MESSAGE_SID_PATTERN, 'messageSid', 'SM... or MM...');
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Messages/${ messageSid }.json`);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'get_message', method: 'GET', url, caller })).body;
  }

  private async listTwimlApps(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const scope = await this.resolveAccountScope(caller, input);
    let url: URL;
    if (input.pageUri !== undefined) {
      url = this.envelope.validateV2010PageUri(input.pageUri, `${ scope.basePath }/`, scope.apiHost);
    } else {
      const query: TwilioFlatRecord = {};
      const friendlyName = this.optionalString(input.friendlyName, 'friendlyName');
      if (friendlyName !== undefined) query.FriendlyName = friendlyName;
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Applications.json`, query);
    }
    return (await this.executeBroker({ accountId: scope.accountId, action: 'list_twiml_apps', method: 'GET', url, caller })).body;
  }

  private async createTwimlApp(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const body: TwilioFlatRecord = {};
    this.assignTwimlAppFields(input, body);
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Applications.json`);
    return (await this.executeBroker({ accountId: scope.accountId, action: 'create_twiml_app', method: 'POST', url, body, caller })).body;
  }

  private async updateTwimlApp(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const applicationSid = this.requireSid(input.applicationSid, TWILIO_APPLICATION_SID_PATTERN, 'applicationSid', 'AP...');
    const body: TwilioFlatRecord = {};
    this.assignTwimlAppFields(input, body);
    if (Object.keys(body).length === 0) {
      throw new TwilioError(400, 'Provide at least one field to update on the Twilio TwiML application.');
    }
    const scope = await this.resolveAccountScope(caller, input);
    const url = this.envelope.buildUrl(scope.apiHost, `${ scope.basePath }/Applications/${ applicationSid }.json`);
    return (await this.executeBroker({
      accountId:   scope.accountId,
      action:      'update_twiml_app',
      method:      'POST',
      url,
      body,
      safeDetails: { applicationSid },
      caller,
    })).body;
  }

  private async listMessagingServices(input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const { accountId, account } = await this.resolveAccountMetadata(caller, input.accountId);
    const messagingHost = this.resolveRegionalHost('messaging', account?.region);
    let url: URL;
    if (input.pageUrl !== undefined) {
      url = this.envelope.validateVersionedPageUrl(input.pageUrl, messagingHost, '/v1/Services');
    } else {
      const query: TwilioFlatRecord = {};
      const pageSize = this.optionalPageSize(input.pageSize);
      if (pageSize !== undefined) query.PageSize = pageSize;
      const pageToken = this.optionalString(input.pageToken, 'pageToken');
      if (pageToken !== undefined) query.PageToken = pageToken;
      url = this.envelope.buildUrl(messagingHost, '/v1/Services', query);
    }
    return (await this.executeBroker({
      accountId,
      action: 'list_messaging_services',
      method: 'GET',
      url,
      caller,
    })).body;
  }

  private async executeBroker(params: BrokerCallParams): Promise<BrokerExecuteResponse> {
    const budgetMs = params.deadlineMs ?? this.endpoints.deadlineMsFor(params.action);
    const safeDetails = this.buildSafeDetails(params);

    // Compute a fresh deadline on every attempt so approved askFirst retries never
    // inherit an expired pre-approval deadline and fail with a false 504 timeout.
    const runAttempt = async(approvalId?: string): Promise<BrokerExecuteResponse> => {
      if (params.caller.signal?.aborted) {
        throw new TwilioError(400, 'Twilio request cancelled. Nothing was sent.');
      }
      const attemptStartedAt = Date.now();
      const context = await this.ports.context(params.caller, params.accountId);
      const deadlineAt = approvalId !== undefined
        ? attemptStartedAt + budgetMs
        : Math.min(
          params.caller.deadlineAt ?? attemptStartedAt + budgetMs,
          attemptStartedAt + budgetMs,
        );
      if (deadlineAt <= Date.now()) {
        throw new TwilioError(504, 'Twilio request deadline expired. Nothing further was sent.');
      }
      const twilio: BrokerTwilioOptions = {
        action:     params.action,
        deadlineAt,
        ...(params.confirm === true ? { confirm: true } : {}),
      };
      const request = this.ports.broker.requestFor(context, {
        operation:    TWILIO_OPERATION,
        ref:          { integrationId: 'twilio', accountId: params.accountId },
        url:          params.url.toString(),
        method:       params.method,
        headers:      params.headers ?? {},
        ...(params.body !== undefined ? { body: params.body } : {}),
        ...(params.bodyEncoding === 'json' ? { bodyEncoding: 'json' as const } : {}),
        ...(approvalId ? { approvalId } : {}),
        injections:   [],
        responseType: params.responseType ?? 'json',
        twilio,
      });
      if (Date.now() >= deadlineAt) {
        throw new TwilioError(504, 'Twilio request deadline expired. Nothing further was sent.');
      }
      if (params.caller.signal?.aborted) {
        throw new TwilioError(400, 'Twilio request cancelled. Nothing was sent.');
      }
      return this.ports.broker.execute(request, params.caller.signal);
    };

    let response: BrokerExecuteResponse;
    try {
      response = this.ports.approvalBridge
        ? await this.ports.approvalBridge.executeWithApproval({
          execute:          approvalId => runAttempt(approvalId),
          conversationId:   params.caller.execution?.thread_id,
          channel:          params.caller.channel,
          toolName:         params.caller.toolName ?? `twilio_${ params.action }`,
          integrationLabel: 'Twilio',
          safeDetails,
          signal:           params.caller.signal,
          humanWaitScope:   params.caller.humanWaitScope,
          fallbackRequest:  {
            method: params.method,
            url:    params.url.toString(),
            ref:    { integrationId: 'twilio', accountId: params.accountId },
          },
        })
        : await runAttempt();
    } catch (error) {
      throw TwilioError.fromFailure(error);
    }
    if (response.status < 200 || response.status >= 300) {
      throw this.responseError(
        response.status,
        response.body,
        this.headerValue(response.headers, 'retry-after'),
        params.subaccountManaged === true,
      );
    }
    return response;
  }

  private buildSafeDetails(params: BrokerCallParams): Record<string, string> {
    const details: Record<string, string> = {
      accountId: TwilioError.sanitizeMessage(params.accountId),
      action:    TwilioError.sanitizeMessage(params.action),
      host:      TwilioError.sanitizeMessage(params.url.hostname),
      method:    params.method,
      path:      TwilioError.sanitizeMessage(params.url.pathname),
    };
    if (params.safeDetails) {
      for (const [key, value] of Object.entries(params.safeDetails)) {
        const cleaned = TwilioError.sanitizeMessage(value);
        if (cleaned) details[key] = cleaned;
      }
    }
    return details;
  }

  private headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    if (!headers) return undefined;
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === target && typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
      }
    }
    return undefined;
  }

  private async resolveAccountMetadata(
    caller: TwilioCaller,
    explicitAccountId: unknown,
  ): Promise<{ accountId: string; account?: TwilioAccountMetadata }> {
    const requestedAccountId = this.parseOptionalAccountId(explicitAccountId);
    const config = await this.getConfig(caller, requestedAccountId);
    const accountId = requestedAccountId ?? config.activeAccountId;
    if (!accountId || !TWILIO_ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new TwilioError(400, 'No active Twilio account is configured. Specify accountId or set an active Twilio account in Integrations.');
    }
    const account = config.accounts.find(candidate => candidate.accountId === accountId);
    return { accountId, account };
  }

  private async resolveAccountIdOnly(caller: TwilioCaller, explicitAccountId: unknown): Promise<string> {
    const parsed = this.parseOptionalAccountId(explicitAccountId);
    if (parsed !== undefined) return parsed;
    const config = await this.getConfig(caller);
    if (!config.activeAccountId || !TWILIO_ACCOUNT_ID_PATTERN.test(config.activeAccountId)) {
      throw new TwilioError(400, 'No active Twilio account is configured. Specify accountId or set an active Twilio account in Integrations.');
    }
    return config.activeAccountId;
  }

  private async resolveAccountScope(caller: TwilioCaller, input: Record<string, unknown>): Promise<ResolvedAccountScope> {
    const requestedAccountId = this.parseOptionalAccountId(input.accountId);
    const explicitSubaccountSid = input.subaccountSid !== undefined
      ? this.requireSid(input.subaccountSid, TWILIO_ACCOUNT_SID_PATTERN, 'subaccountSid', 'AC...')
      : undefined;
    const config = await this.getConfig(caller, requestedAccountId);
    const accountId = requestedAccountId ?? config.activeAccountId;
    if (!accountId || !TWILIO_ACCOUNT_ID_PATTERN.test(accountId)) {
      throw new TwilioError(400, 'No active Twilio account is configured. Specify accountId or set an active Twilio account in Integrations.');
    }
    const account = config.accounts.find(candidate => candidate.accountId === accountId);
    if (!account) {
      throw new TwilioError(404, `Twilio account "${ accountId }" was not found. Configure it in Integrations.`);
    }
    if (!account.account_sid || !TWILIO_ACCOUNT_SID_PATTERN.test(account.account_sid)) {
      throw new TwilioError(400, `Twilio account "${ accountId }" is missing a valid Account SID (AC...). Configure it in Integrations.`);
    }
    const accountSid = explicitSubaccountSid ?? account.account_sid;
    return {
      accountId,
      accountSid,
      basePath: this.endpoints.accountBasePath(accountSid),
      apiHost:  this.resolveRegionalHost('api', account.region),
      account,
    };
  }

  private resolveRegionalHost(service: string, region?: string): TwilioAllowedHost {
    try {
      return this.endpoints.regionalHost(service, region);
    } catch (error) {
      throw new TwilioError(400, error instanceof Error ? error.message : 'Invalid Twilio regional host.');
    }
  }

  private assignNumberConfigFields(input: Record<string, unknown>, body: TwilioFlatRecord): void {
    this.assignTwimlAppFields(input, body);
    const voiceFallbackUrl = this.optionalAllowEmptyString(input.voiceFallbackUrl, 'voiceFallbackUrl');
    if (voiceFallbackUrl !== undefined) body.VoiceFallbackUrl = voiceFallbackUrl;
    if (input.voiceFallbackMethod !== undefined) {
      body.VoiceFallbackMethod = this.requireEnumCaseInsensitive(
        input.voiceFallbackMethod,
        TWILIO_CALLBACK_METHODS,
        'voiceFallbackMethod',
      ).toUpperCase();
    }
    if (input.voiceApplicationSid !== undefined) {
      const value = this.optionalAllowEmptyString(input.voiceApplicationSid, 'voiceApplicationSid');
      if (value !== undefined) {
        if (value.length > 0 && !TWILIO_APPLICATION_SID_PATTERN.test(value)) {
          throw new TwilioError(400, 'Twilio voiceApplicationSid must match AP followed by 32 hex characters.');
        }
        body.VoiceApplicationSid = value;
      }
    }
    if (input.smsApplicationSid !== undefined) {
      const value = this.optionalAllowEmptyString(input.smsApplicationSid, 'smsApplicationSid');
      if (value !== undefined) {
        if (value.length > 0 && !TWILIO_APPLICATION_SID_PATTERN.test(value)) {
          throw new TwilioError(400, 'Twilio smsApplicationSid must match AP followed by 32 hex characters.');
        }
        body.SmsApplicationSid = value;
      }
    }
  }

  private assignTwimlAppFields(input: Record<string, unknown>, body: TwilioFlatRecord): void {
    const friendlyName = this.optionalAllowEmptyString(input.friendlyName, 'friendlyName');
    if (friendlyName !== undefined) body.FriendlyName = friendlyName;
    const voiceUrl = this.optionalAllowEmptyString(input.voiceUrl, 'voiceUrl');
    if (voiceUrl !== undefined) body.VoiceUrl = voiceUrl;
    if (input.voiceMethod !== undefined) {
      body.VoiceMethod = this.requireEnumCaseInsensitive(input.voiceMethod, TWILIO_CALLBACK_METHODS, 'voiceMethod').toUpperCase();
    }
    const smsUrl = this.optionalAllowEmptyString(input.smsUrl, 'smsUrl');
    if (smsUrl !== undefined) body.SmsUrl = smsUrl;
    if (input.smsMethod !== undefined) {
      body.SmsMethod = this.requireEnumCaseInsensitive(input.smsMethod, TWILIO_CALLBACK_METHODS, 'smsMethod').toUpperCase();
    }
    const statusCallback = this.optionalAllowEmptyString(input.statusCallback, 'statusCallback');
    if (statusCallback !== undefined) body.StatusCallback = statusCallback;
  }

  private resolveTransferAccountSid(input: Record<string, unknown>): string | undefined {
    const hasNewAccountSid = input.newAccountSid !== undefined;
    const hasAccountSid = input.AccountSid !== undefined;
    if (!hasNewAccountSid && !hasAccountSid) return undefined;
    const newSid = hasNewAccountSid
      ? this.requireSid(input.newAccountSid, TWILIO_ACCOUNT_SID_PATTERN, 'newAccountSid', 'AC...')
      : undefined;
    const rawSid = hasAccountSid
      ? this.requireSid(input.AccountSid, TWILIO_ACCOUNT_SID_PATTERN, 'AccountSid', 'AC...')
      : undefined;
    if (newSid && rawSid && newSid !== rawSid) {
      throw new TwilioError(400, 'Conflicting newAccountSid and AccountSid values were supplied.');
    }
    return newSid ?? rawSid;
  }

  private parseMediaUrls(input: unknown): string[] {
    const list = this.parseStringOrArray(input, 'mediaUrl');
    if (list.length === 0) throw new TwilioError(400, 'Twilio mediaUrl must not be empty.');
    if (list.length > MAX_MEDIA_URLS) {
      throw new TwilioError(400, `Twilio send_message supports at most ${ MAX_MEDIA_URLS } MediaUrl entries.`);
    }
    for (const item of list) {
      if (!/^https?:\/\/\S+$/i.test(item)) {
        throw new TwilioError(400, 'Each Twilio mediaUrl entry must be a valid http(s) URL.');
      }
    }
    return list;
  }

  private parseStringOrArray(input: unknown, field: string): string[] {
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) throw new TwilioError(400, `Twilio ${ field } must not be empty.`);
      return [trimmed];
    }
    if (Array.isArray(input)) {
      const result: string[] = [];
      for (const item of input) {
        if (typeof item !== 'string' || !item.trim()) {
          throw new TwilioError(400, `Twilio ${ field } entries must be non-empty strings.`);
        }
        result.push(item.trim());
      }
      return result;
    }
    throw new TwilioError(400, `Twilio ${ field } must be a string or an array of strings.`);
  }

  private parseOptionalAccountId(input: unknown): string | undefined {
    if (input === undefined) return undefined;
    if (typeof input !== 'string' || !TWILIO_ACCOUNT_ID_PATTERN.test(input)) {
      throw new TwilioError(400, 'Twilio accountId must be 1–128 characters of letters, numbers, ".", "_", or "-".');
    }
    return input;
  }

  private requireSid(input: unknown, pattern: RegExp, field: string, formatHint: string): string {
    if (typeof input !== 'string' || !pattern.test(input)) {
      throw new TwilioError(400, `Provide a valid Twilio ${ field } (${ formatHint }).`);
    }
    return input;
  }

  private requireNonEmptyString(input: unknown, field: string): string {
    if (typeof input !== 'string' || !input.trim()) {
      throw new TwilioError(400, `Provide a non-empty Twilio ${ field }.`);
    }
    return input.trim();
  }

  private optionalString(input: unknown, field: string): string | undefined {
    if (input === undefined) return undefined;
    if (typeof input !== 'string') throw new TwilioError(400, `Twilio ${ field } must be a string.`);
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private optionalAllowEmptyString(input: unknown, field: string): string | undefined {
    if (input === undefined) return undefined;
    if (typeof input !== 'string') throw new TwilioError(400, `Twilio ${ field } must be a string.`);
    return input.trim();
  }

  private optionalBoolean(input: unknown, field: string): boolean | undefined {
    if (input === undefined) return undefined;
    if (typeof input !== 'boolean') throw new TwilioError(400, `Twilio ${ field } must be a boolean.`);
    return input;
  }

  private optionalPageSize(input: unknown): number | undefined {
    if (input === undefined) return undefined;
    if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 1 || input > MAX_PAGE_SIZE) {
      throw new TwilioError(400, `Twilio pageSize must be an integer between 1 and ${ MAX_PAGE_SIZE }.`);
    }
    return input;
  }

  private assertNoRemovedAlertParams(input: Record<string, unknown>): void {
    if (input.pageUri !== undefined) {
      throw new TwilioError(400, 'Twilio list_alerts no longer supports v2010 pageUri on Monitor v1 Alerts. Use pageUrl instead.');
    }
    if (input.subaccountSid !== undefined) {
      throw new TwilioError(400, 'Twilio list_alerts does not support subaccountSid on Monitor v1 Alerts. Configure or select the target account in Vault via accountId.');
    }
    if (input.messageDate !== undefined) {
      throw new TwilioError(400, 'Twilio list_alerts no longer supports v2010 messageDate on Monitor v1 Alerts. Use startDate and/or endDate instead.');
    }
  }

  private resolveAlertLogLevel(input: Record<string, unknown>): TwilioAlertLogLevel | undefined {
    const hasLogLevel = input.logLevel !== undefined;
    const hasLegacyLog = input.log !== undefined;
    if (hasLogLevel && hasLegacyLog) {
      throw new TwilioError(400, 'Specify either logLevel or legacy log for Twilio list_alerts, not both.');
    }
    if (hasLogLevel) {
      return this.requireEnumCaseInsensitive(input.logLevel, TWILIO_ALERT_LOG_LEVELS, 'logLevel');
    }
    if (hasLegacyLog) {
      if (input.log === 0 || (typeof input.log === 'string' && input.log.trim() === '0')) {
        return 'error';
      }
      if (input.log === 1 || (typeof input.log === 'string' && input.log.trim() === '1')) {
        return 'warning';
      }
      throw new TwilioError(400, 'Twilio list_alerts legacy log must be 0 ("error") or 1 ("warning"), or use logLevel (error, warning, notice, debug).');
    }
    return undefined;
  }

  private resolveAlertDateBound(
    primaryValue: unknown,
    primaryField: string,
    legacyValue: unknown,
    legacyField: string,
  ): string | undefined {
    const hasPrimary = primaryValue !== undefined;
    const hasLegacy = legacyValue !== undefined;
    if (hasPrimary && hasLegacy) {
      throw new TwilioError(400, `Specify either ${ primaryField } or legacy ${ legacyField } for Twilio list_alerts, not both.`);
    }
    if (hasPrimary) {
      return this.requireNonEmptyString(primaryValue, primaryField);
    }
    if (hasLegacy) {
      return this.requireNonEmptyString(legacyValue, legacyField);
    }
    return undefined;
  }

  private requireEnum<T extends string>(input: unknown, allowed: readonly T[], field: string): T {
    if (typeof input !== 'string' || !(allowed as readonly string[]).includes(input)) {
      throw new TwilioError(400, `Twilio ${ field } must be one of: ${ allowed.join(', ') }.`);
    }
    return input as T;
  }

  private requireEnumCaseInsensitive<T extends string>(input: unknown, allowed: readonly T[], field: string): T {
    if (typeof input !== 'string') {
      throw new TwilioError(400, `Twilio ${ field } must be one of: ${ allowed.join(', ') }.`);
    }
    const lower = input.trim().toLowerCase();
    const match = allowed.find(item => item.toLowerCase() === lower);
    if (!match) {
      throw new TwilioError(400, `Twilio ${ field } must be one of: ${ allowed.join(', ') }.`);
    }
    return match;
  }

  private responseError(status: number, body: unknown, retryAfter?: string, subaccountManaged = false): TwilioError {
    if ((status === 401 || status === 403) && subaccountManaged) {
      return new TwilioError(status, SUBACCOUNT_AUTH_HINT);
    }
    if (status === 401 || status === 403) {
      return new TwilioError(status, 'Twilio rejected the credential or denied this operation. Check the selected Twilio account in Integrations.');
    }
    if (status === 404) {
      return new TwilioError(404, 'Twilio could not find the requested resource.');
    }
    if (status === 429) {
      const safe = TwilioError.safeRetryAfter(retryAfter);
      const seconds = safe ? Number(safe) : undefined;
      return new TwilioError(
        429,
        seconds
          ? `Twilio is rate limiting requests. Retry in ${ seconds } second${ seconds === 1 ? '' : 's' }.`
          : 'Twilio is rate limiting requests. Retry later.',
        safe,
      );
    }
    if (status >= 500) {
      return new TwilioError(status, 'Twilio is temporarily unavailable. Check whether a write succeeded before retrying.');
    }
    const payload = body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : undefined;
    const twilioCode = typeof payload?.code === 'number' && Number.isSafeInteger(payload.code) ? payload.code : undefined;
    const rawMessage = typeof payload?.message === 'string' && payload.message.trim()
      ? TwilioError.sanitizeMessage(payload.message)
      : undefined;
    if (rawMessage) {
      const suffix = twilioCode !== undefined ? ` (Twilio ${ twilioCode })` : '';
      return new TwilioError(status, `Twilio rejected this request (HTTP ${ status }${ suffix }): ${ rawMessage }`, undefined, twilioCode);
    }
    return new TwilioError(status, `Twilio rejected this request (HTTP ${ status }). Check the SIDs and parameters against the Twilio API documentation.`);
  }

  private static boolFlag(value: unknown): boolean {
    return value === true || value === 'true';
  }

  private static nonEmpty(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private static parsePhoneNumber(value: unknown): string | undefined {
    const trimmed = TwilioClient.nonEmpty(value);
    return trimmed && E164_PHONE_NUMBER_PATTERN.test(trimmed) ? trimmed : undefined;
  }

  private static parseVoiceAllowedCallers(value: unknown): string[] | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const seen = new Set<string>();
    const parsed: string[] = [];
    for (const segment of trimmed.split(',')) {
      const entry = segment.trim();
      if (!entry || !E164_PHONE_NUMBER_PATTERN.test(entry)) return undefined;
      if (!seen.has(entry)) {
        seen.add(entry);
        parsed.push(entry);
        if (parsed.length > MAX_VOICE_ALLOWED_CALLERS) return undefined;
      }
    }
    return parsed.length > 0 ? parsed : undefined;
  }
}
