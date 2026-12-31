// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

import { AgentSessionDirectory } from '../AgentSessionDirectory';
import { GUEST_PROVIDER_FILES_ROOT } from '../GuestRuntimeTransport';
import { CONTAINER_GIT_CACHE_ROOT } from '../gitCache/GitCachePaths';

import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { GuestIdentityProvider, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

/** Guest tmpfs root of every agent secret dir (per-agent sandboxes use `<root>/<container>-<jti>`). */
export const AGENT_SECRETS_ROOT = '/dev/shm/sulla-agent-secrets';
/** In-container mount of a workspace's secret parent; each session's dir is a direct child. */
export const SHARED_WORKSPACE_SECRETS_MOUNT = AgentSessionDirectory.SHARED_ROOT;
/** In-container mount of a workspace's provider-files parent; each session's dir is a direct child. */
export const SHARED_WORKSPACE_PROVIDER_FILES_MOUNT = '/run/sulla-provider-files-ws';
/** Virtual per-session pod id prefix. Never `sulla-agent-`: per-agent cleanup paths match that. */
export const SHARED_WORKSPACE_SESSION_PREFIX = 'sulla-wss-';

/** Bounded, nonblocking read of one regular Git pointer file without following a symlink. */
export const WORKTREE_GIT_METADATA_READ = 'const fs=require("node:fs"),c=fs.constants,fd=fs.openSync(process.argv[1],c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK);try{const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1)process.exit(73);const b=Buffer.alloc(4097);let n=0,total=0;while(total<b.length&&(n=fs.readSync(fd,b,total,b.length-total,total))!==0)total+=n;if(total===b.length)process.exit(73);const text=b.subarray(0,total).toString("utf8");if(text.includes("\\n")&&(!text.endsWith("\\n")||text.indexOf("\\n")!==text.length-1))process.exit(73);process.stdout.write(text);}finally{fs.closeSync(fd);}';

/** Resolve and use a worktree Git directory only after validating its Git file and metadata pointers. */
export const WORKTREE_GIT_SECURITY = [
  'read_git_metadata() {',
  "  node -e 'const fs=require(\"node:fs\"),c=fs.constants,fd=fs.openSync(process.argv[1],c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK);try{const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1)process.exit(73);const b=Buffer.alloc(4097);let n=0,total=0;while(total<b.length&&(n=fs.readSync(fd,b,total,b.length-total,total))!==0)total+=n;if(total===b.length)process.exit(73);const text=b.subarray(0,total).toString(\"utf8\");if(text.includes(\"\\n\")&&(!text.endsWith(\"\\n\")||text.indexOf(\"\\n\")!==text.length-1))process.exit(73);process.stdout.write(text);}finally{fs.closeSync(fd);}' \"$1\"",
  '}',
  'resolve_admin() {',
  '  [ ! -L "$wt" ] && [ -d "$wt" ] || return 1',
  '  main=$(realpath -e -- "$main") || return 1',
  '  wt=$(realpath -e -- "$wt") || return 1',
  '  [ -d "$main/.git" ] && [ ! -L "$main/.git" ] && [ -f "$wt/.git" ] && [ ! -L "$wt/.git" ] || return 1',
  '  gitfile=$(read_git_metadata "$wt/.git") || return 1',
  '  case "$gitfile" in "gitdir: "*) gitdir=${gitfile#gitdir: };; *) return 1;; esac',
  '  [ -n "$gitdir" ] || return 1',
  '  case "/$gitdir/" in */../*) return 1;; esac',
  '  case "$gitdir" in /*) candidate="$gitdir";; *) candidate="$wt/$gitdir";; esac',
  '  [ -d "$main/.git/worktrees" ] && [ ! -L "$main/.git/worktrees" ] || return 1',
  '  root=$(realpath -e -- "$main/.git/worktrees") || return 1',
  '  gd=$(realpath -e -- "$candidate") || return 1',
  '  case "$gd" in "$root"/*) ;; *) return 1;; esac',
  '  [ ! -L "$gd" ] && [ -d "$gd" ] || return 1',
  '  gitdir="$gd/gitdir"; [ -f "$gitdir" ] && [ ! -L "$gitdir" ] || return 1',
  '  back=$(read_git_metadata "$gitdir") || return 1; [ -n "$back" ] || return 1',
  '  case "$back" in /*) backpath="$back";; *) backpath="$gd/$back";; esac',
  '  expected=$(realpath -m -- "$wt/.git") || return 1',
  '  actual=$(realpath -m -- "$backpath") || return 1',
  '  [ "$actual" = "$expected" ] || return 1',
  '  commondir="$gd/commondir"; [ -f "$commondir" ] && [ ! -L "$commondir" ] || return 1',
  '  common=$(read_git_metadata "$commondir") || return 1; [ "$common" = ../.. ] || return 1',
  '  main_git=$(realpath -e -- "$main/.git") || return 1',
  '  resolved_common=$(realpath -e -- "$gd/$common") || return 1',
  '  [ "$resolved_common" = "$main_git" ] || return 1',
  '  owner_uid=$(stat -c %u -- "$wt") || return 1',
  '  owner_gid=$(stat -c %g -- "$wt") || return 1',
  '  case "$owner_uid" in ""|*[!0-9]*) return 1;; esac',
  '  case "$owner_gid" in ""|*[!0-9]*) return 1;; esac',
  '  [ "$owner_uid" != 0 ] || [ "${allow_root_owner:-no}" = yes ] || return 1',
  '}',
  'git_worktree() {',
  '  [ "${owner_uid:-0}" -gt 0 ] || { echo "Refusing to run git_worktree as uid 0" >&2; return 1; }',
  '  setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_COMMON_DIR="$main/.git" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_OPTIONAL_LOCKS="${git_optional_locks:-0}" GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c safe.directory="$wt" -c safe.directory="$gd" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external= -c core.attributesFile=/dev/null --git-dir="$gd" --work-tree="$wt" "$@"',
  '}',
].join('\n');

/** Fix Git config ownership through an O_NOFOLLOW descriptor after validating its parent directory. */
export const WORKTREE_GIT_CONFIG_SECURITY = [
  'secure_git_config() {',
  "  node -e 'const fs=require(\"node:fs\"),p=require(\"node:path\"),c=fs.constants,[file,dir,expected,optional]=process.argv.slice(1),dfd=fs.openSync(dir,c.O_RDONLY|c.O_DIRECTORY|c.O_NOFOLLOW|c.O_NONBLOCK);try{if(fs.realpathSync(dir)!==expected||fs.realpathSync(\"/proc/self/fd/\"+dfd)!==expected||p.dirname(file)!==dir)process.exit(73);let fd;try{fd=fs.openSync(\"/proc/self/fd/\"+dfd+\"/\"+p.basename(file),c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK);}catch(error){if(optional===\"yes\"&&error.code===\"ENOENT\")process.exit(0);throw error;}try{const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.nlink!==1)process.exit(73);fs.fchownSync(fd,0,0);fs.fchmodSync(fd,0o644);}finally{fs.closeSync(fd);}}finally{fs.closeSync(dfd);}' \"$1\" \"$2\" \"$3\" \"${4:-no}\"",
  '}',
].join('\n');

/** Apply ownership/modes through opened file descriptors so a session cannot swap a symlink under a root walk. */
export const SESSION_WORKTREE_PERMISSIONS = [
  "const fs=require('node:fs'),c=fs.constants;",
  "const [root,uidText,gidText,access]=process.argv.slice(1),uid=Number(uidText),gid=Number(gidText),privateMode=access==='private';",
  "if(!Number.isSafeInteger(uid)||!Number.isSafeInteger(gid)||uid<0||gid<0)process.exit(73);",
  "if(access!=='private'&&access!=='shared')process.exit(73);",
  "const dirFlags=c.O_RDONLY|c.O_DIRECTORY|c.O_NOFOLLOW;",
  "function opened(path,flags){return fs.openSync(path,flags|c.O_NOFOLLOW|c.O_NONBLOCK);}",
  "function visit(fd){",
  " const stat=fs.fstatSync(fd); if(!stat.isDirectory()&&!stat.isFile())return;",
  " if(stat.isDirectory()){fs.fchownSync(fd,uid,gid);fs.fchmodSync(fd,privateMode?0o700:0o750);for(const name of fs.readdirSync('/proc/self/fd/'+fd)){let child;try{child=opened('/proc/self/fd/'+fd+'/'+name,dirFlags);}catch(error){if(error.code==='ELOOP'||error.code==='ENOENT')continue;try{child=opened('/proc/self/fd/'+fd+'/'+name,c.O_RDONLY);}catch(next){if(next.code==='ELOOP'||next.code==='ENOENT')continue;throw next;}}try{const childStat=fs.fstatSync(child);if(childStat.isDirectory())visit(child);else if(childStat.isFile()){if(childStat.nlink>1)continue;const owner=childStat.mode&0o700;fs.fchownSync(child,uid,gid);fs.fchmodSync(child,owner|(privateMode?0:((owner&0o100)?0o050:0o040)));}}finally{fs.closeSync(child);}}",
  " }else{if(stat.nlink>1)return;fs.fchownSync(fd,uid,gid);const owner=stat.mode&0o700;fs.fchmodSync(fd,owner|(privateMode?0:((owner&0o100)?0o050:0o040)));}",
  "}",
  "if(fs.realpathSync(root)!==root)process.exit(73);const fd=opened(root,dirFlags);try{visit(fd);}finally{fs.closeSync(fd);}",
].join('\n');

/** Root-owned shared Git metadata. User-writable worktree content is never followed during permission updates. */
export const SHARED_GIT_PERMISSIONS = [
  "const fs=require('node:fs'),c=fs.constants;",
  "const [mode,root,baseText,sessionText,gidText,worktree]=process.argv.slice(1),base=Number(baseText),session=Number(sessionText),gid=Number(gidText);",
  "if(!Number.isSafeInteger(base)||!Number.isSafeInteger(session)||!Number.isSafeInteger(gid)||base<0||session<0||gid<0)process.exit(73);",
  "const nofollow=c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK,dirFlags=nofollow|c.O_DIRECTORY;",
  "function open(path,flags){return fs.openSync(path,flags|c.O_NOFOLLOW|c.O_NONBLOCK);}",
  "function secureTree(path,owner,group,dirMode,fileMode,skipName){const fd=open(path,dirFlags);try{const stat=fs.fstatSync(fd);if(!stat.isDirectory())process.exit(73);fs.fchownSync(fd,owner,group);fs.fchmodSync(fd,dirMode);for(const name of fs.readdirSync('/proc/self/fd/'+fd)){if(name===skipName)continue;let child;try{child=open('/proc/self/fd/'+fd+'/'+name,dirFlags);}catch(error){if(error.code==='ELOOP'||error.code==='ENOENT')continue;if(error.code==='ENOTDIR'){try{child=open('/proc/self/fd/'+fd+'/'+name,nofollow);}catch(next){if(next.code==='ELOOP'||next.code==='ENOENT')continue;throw next;}}else throw error;}try{const s=fs.fstatSync(child);if(s.isDirectory()){fs.closeSync(child);child=undefined;secureTree('/proc/self/fd/'+fd+'/'+name,owner,group,dirMode,fileMode);}else if(s.isFile()){if(s.nlink>1)continue;fs.fchownSync(child,owner,group);fs.fchmodSync(child,fileMode(s));}}finally{if(child!==undefined)fs.closeSync(child);}}}finally{fs.closeSync(fd);}}",
  "function secureFile(path,owner,group,mode){let fd;try{fd=open(path,nofollow);}catch(error){if(error.code==='ELOOP'||error.code==='ENOENT')return false;throw error;}try{const s=fs.fstatSync(fd);if(!s.isFile())process.exit(73);if(s.nlink>1)return false;fs.fchownSync(fd,owner,group);fs.fchmodSync(fd,typeof mode==='function'?mode(s):mode);return true;}finally{fs.closeSync(fd);}}",
  "function readSmallFile(path){const fd=open(path,nofollow);try{const s=fs.fstatSync(fd);if(!s.isFile()||s.nlink!==1)process.exit(73);const b=Buffer.alloc(4097);let total=0,n=0;while(total<b.length&&(n=fs.readSync(fd,b,total,b.length-total,total))!==0)total+=n;if(total===b.length)process.exit(73);return b.subarray(0,total).toString('utf8');}finally{fs.closeSync(fd);}}",
  "function resolveAdmin(){const p=require('node:path'),gitFile=worktree+'/.git';if(fs.realpathSync(worktree)!==worktree)process.exit(73);const gitText=readSmallFile(gitFile),gitLine=gitText.split(/\\r?\\n/,1)[0],match=/^gitdir: (.+)$/.exec(gitLine);if(gitText.slice(gitLine.length).trim()||!match||match[1].split('/').includes('..'))process.exit(73);const candidate=p.isAbsolute(match[1])?match[1]:p.resolve(worktree,match[1]),admin=fs.realpathSync(candidate),realWorktrees=fs.realpathSync(wtDir);if(admin===realWorktrees||!admin.startsWith(realWorktrees+p.sep))process.exit(73);const adminFd=open(admin,dirFlags);fs.closeSync(adminFd);const back=readSmallFile(admin+'/gitdir').trim();if(!back)process.exit(73);const backPath=p.isAbsolute(back)?back:p.resolve(admin,back);if(fs.realpathSync(backPath)!==fs.realpathSync(gitFile))process.exit(73);const common=readSmallFile(admin+'/commondir').trim();if(!common)process.exit(73);const commonPath=p.isAbsolute(common)?common:p.resolve(admin,common);if(fs.realpathSync(commonPath)!==fs.realpathSync(root))process.exit(73);return admin;}",
  "if(fs.realpathSync(root)!==root)process.exit(73);",
  "const config=root+'/config',wtDir=root+'/worktrees';",
  "if(mode==='common'){const top=open(root,dirFlags);try{fs.fchownSync(top,0,gid);fs.fchmodSync(top,0o750);}finally{fs.closeSync(top);}if(!secureFile(config,0,0,0o644))process.exit(73);for(const name of ['hooks','info']){const p=root+'/'+name;try{secureTree(p,0,0,0o755,s=>0o644);}catch(error){if(error.code!=='ENOENT')throw error;}}for(const name of ['objects','refs','logs']){const p=root+'/'+name;try{secureTree(p,base,gid,0o2770,s=>0o660);}catch(error){if(error.code!=='ENOENT')throw error;}}if(fs.existsSync(root+'/packed-refs')&&!secureFile(root+'/packed-refs',0,0,0o644))process.exit(73);const wd=open(wtDir,dirFlags);try{fs.fchownSync(wd,base,gid);fs.fchmodSync(wd,0o2750);for(const name of fs.readdirSync('/proc/self/fd/'+wd)){let child;try{child=open('/proc/self/fd/'+wd+'/'+name,dirFlags);}catch(error){if(error.code==='ELOOP'||error.code==='ENOENT')continue;throw error;}try{const st=fs.fstatSync(child);if(st.isDirectory()){fs.closeSync(child);child=undefined;const admin=wtDir+'/'+name;secureTree(admin,st.uid,gid,0o2750,s=>{const owner=s.mode&0o700;return owner|((owner&0o100)?0o050:0o040);});if(fs.existsSync(admin+'/config.worktree')&&!secureFile(admin+'/config.worktree',0,0,0o644))process.exit(73);}}finally{if(child!==undefined)fs.closeSync(child);}}}finally{fs.closeSync(wd);}for(const name of fs.readdirSync(root)){if(['config','hooks','info','objects','refs','logs','packed-refs','worktrees'].includes(name))continue;const p=root+'/'+name;try{const fd=open(p,dirFlags);try{fs.fchownSync(fd,base,gid);fs.fchmodSync(fd,0o2750);}finally{fs.closeSync(fd);}secureTree(p,base,gid,0o2750,s=>{const owner=s.mode&0o700;return owner|0o040;});}catch(error){if(error.code==='ELOOP'||error.code==='ENOENT')continue;try{secureFile(p,base,gid,s=>{const owner=s.mode&0o700;return owner|0o040;});}catch(next){if(next.code!=='ELOOP'&&next.code!=='ENOENT')throw next;}}}}",
  "else if(mode==='common-root'){const top=open(root,dirFlags);try{fs.fchownSync(top,0,gid);fs.fchmodSync(top,0o750);}finally{fs.closeSync(top);}if(!secureFile(config,0,0,0o644))process.exit(73);if(fs.existsSync(root+'/packed-refs')&&!secureFile(root+'/packed-refs',0,0,0o644))process.exit(73);const exclude=root+'/info/exclude';if(fs.existsSync(exclude)&&!secureFile(exclude,0,0,0o644))process.exit(73);}",
  "else if(mode==='base'){const admin=resolveAdmin(),adminFd=open(admin,dirFlags),adminStat=fs.fstatSync(adminFd);fs.closeSync(adminFd);if(adminStat.uid!==0&&adminStat.uid!==base)process.exit(73);secureTree(admin,base,gid,0o2750,s=>{const owner=s.mode&0o700;return owner|((owner&0o100)?0o050:0o040);});}",
  "else if(mode==='session'){const admin=resolveAdmin(),configWorktree=admin+'/config.worktree';let configStat;try{configStat=fs.lstatSync(configWorktree);}catch(error){if(error.code!=='ENOENT')throw error;}if(configStat&&!configStat.isFile())process.exit(73);secureTree(admin,session,gid,0o2750,s=>{const owner=s.mode&0o700;return owner|((owner&0o100)?0o050:0o040);},'config.worktree');if(configStat&&!secureFile(configWorktree,0,0,0o644))process.exit(73);}else process.exit(73);",
].join('\n');

/**
 * The per-workspace parents that hold every session's secrets, provider files
 * and homes. The secret and provider-files parents are bind-mounted read-only
 * into the workspace container once, at create; a session that joins later
 * only adds a child dir, which the bind shows without a re-create.
 *
 * Both guest parents sit under a `ws-<slug>/` dir, so the launcher's
 * per-agent sweeps (`container-*`, `file-*`, depth-2 secret files) never
 * match a session dir (S2 plan §2.3b/§2.3c).
 */
export class SharedWorkspaceSessionRoots {
  private constructor(private readonly layout: SharedWorkspaceLayout) {}

  static forLayout(layout: SharedWorkspaceLayout): SharedWorkspaceSessionRoots {
    return new SharedWorkspaceSessionRoots(layout);
  }

  get secretsParent(): string { return `${ AGENT_SECRETS_ROOT }/ws-${ this.layout.slug }` }
  get providerFilesParent(): string { return `${ GUEST_PROVIDER_FILES_ROOT }/ws-${ this.layout.slug }` }
  /** Inside the workspace root bind, so homes are at the same path in the guest and the container. */
  get sessionsDir(): string { return `${ this.layout.stateDir }/agents` }

  /** `--volume` args for the workspace container (read-only; the guest writes, the provider reads). */
  bindArgs(): string[] {
    return [
      '--volume', `${ this.secretsParent }:${ SHARED_WORKSPACE_SECRETS_MOUNT }:ro`,
      '--volume', `${ this.providerFilesParent }:${ SHARED_WORKSPACE_PROVIDER_FILES_MOUNT }:ro`,
    ];
  }
}

/** A session id parsed back into the job task that owns it. */
export interface SharedWorkspaceSessionOwner {
  jobId:     string;
  taskIndex: number;
  /** Writer-lease holder id: `<jobId>#<taskIndex>`. */
  holderId:  string;
}

/**
 * Formats and parses session ids: `sulla-wss-<jobId>-<taskIndex>`.
 *
 * Job ids are limited to `[A-Za-z0-9_-]` (no `.`), so `.` can separate a
 * session id from a per-lifecycle suffix (`<sessionId>.<jti>` secret dirs,
 * `<sessionId>.XXXXXXXX` provider-file dirs) and a sweeper can always map a
 * leftover dir back to its owner. Everything stays inside the
 * `[A-Za-z0-9_.-]` charset the lease and CLI secret-dir checks accept.
 */
export class SharedWorkspaceSessionId {
  private static readonly JOB_ID = /^[A-Za-z0-9_-]{1,120}$/;
  private static readonly SESSION = /^sulla-wss-([A-Za-z0-9_-]{1,120})-(\d{1,6})$/;

  static format(jobId: string, taskIndex: number): string {
    if (!SharedWorkspaceSessionId.JOB_ID.test(jobId)) throw new Error(`Job id not usable for a shared workspace session: ${ jobId }`);
    if (!Number.isSafeInteger(taskIndex) || taskIndex < 0 || taskIndex > 999_999) throw new Error(`Invalid task index for a shared workspace session: ${ taskIndex }`);
    return `${ SHARED_WORKSPACE_SESSION_PREFIX }${ jobId }-${ taskIndex }`;
  }

  /** Accepts a bare session id or a `<sessionId>.<suffix>` dir name. `null` for anything else. */
  static parse(name: string): SharedWorkspaceSessionOwner | null {
    const sessionId = name.split('.', 1)[0];
    const match = SharedWorkspaceSessionId.SESSION.exec(sessionId);
    if (!match) return null;
    const taskIndex = Number(match[2]);
    return { jobId: match[1], taskIndex, holderId: `${ match[1] }#${ taskIndex }` };
  }
}

/**
 * One agent's session inside a shared workspace container: its virtual pod
 * id, its writer-lease holder id, and every path it owns. Pure: nothing is
 * created here (see SharedWorkspaceSessionDirectories).
 */
export class SharedWorkspaceSession {
  readonly sessionId: string;
  readonly holderId: string;
  readonly roots: SharedWorkspaceSessionRoots;

  private constructor(readonly layout: SharedWorkspaceLayout, readonly jobId: string, readonly taskIndex: number) {
    this.sessionId = SharedWorkspaceSessionId.format(jobId, taskIndex);
    this.holderId = `${ jobId }#${ taskIndex }`;
    this.roots = SharedWorkspaceSessionRoots.forLayout(layout);
  }

  static for(layout: SharedWorkspaceLayout, jobId: string, taskIndex: number): SharedWorkspaceSession {
    return new SharedWorkspaceSession(layout, jobId, taskIndex);
  }

  /** The container the session's commands run in (physical); `sessionId` is the logical pod id. */
  get containerName(): string { return this.layout.containerName }
  get sessionDir(): string { return `${ this.roots.sessionsDir }/${ this.sessionId }` }
  get homeDir(): string { return `${ this.sessionDir }/home` }
  get tmpDir(): string { return `${ this.sessionDir }/tmp` }

  /** Prefix for this session's provider-file dir under the workspace provider-files parent. */
  get providerFilesPrefix(): string { return `${ this.sessionId }.` }

  /** `<sessionId>.<jti>`: one per lifecycle, so a relaunch never reuses a revoked lease dir. */
  secretDirName(capabilityJti: string): string {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(capabilityJti)) throw new Error('Invalid capability id for a session secret dir');
    return `${ this.sessionId }.${ capabilityJti }`;
  }

  /** Guest path the launcher provisions secrets and lease files into. */
  secretGuestDir(capabilityJti: string): string {
    return `${ this.roots.secretsParent }/${ this.secretDirName(capabilityJti) }`;
  }

  /** The same dir as the session's processes see it; the value of `SULLA_AGENT_SESSION_DIR`. */
  secretMountPath(capabilityJti: string): string {
    return `${ SHARED_WORKSPACE_SECRETS_MOUNT }/${ this.secretDirName(capabilityJti) }`;
  }
}

/** Inputs for one session's per-exec environment. */
export interface SharedWorkspaceSessionEnvironmentInput {
  secretMountPath: string;
  provider:        string;
  model?:          string | null;
  /** The egress env the launcher computed (proxy URLs, CA path); merged last. */
  egressEnv?:      Record<string, string>;
}

/**
 * Builds the env each `docker exec` of a session passes, so N agents in one
 * container get N homes, temp dirs and secret dirs (S2 plan §2.8).
 *
 * `runtimeBase` is the per-agent runtime env
 * (`AgentContainerWorkspacePolicy.runtimeEnvironment()`); its `/home/sulla`
 * and `/tmp` paths are moved into the session's home and tmp. Keys the
 * shared package store sets at container create are dropped, so every
 * session keeps using the one shared store.
 */
export class SharedWorkspaceSessionEnvironment {
  private static readonly KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
  private static readonly SANDBOX_HOME = '/home/sulla';
  private static readonly SANDBOX_TMP = '/tmp';

  constructor(
    private readonly runtimeBase: Record<string, string>,
    private readonly sharedStoreEnv: Record<string, string>,
    private readonly toolApi: { host: string; url: string } = { host: 'sulla_tools', url: 'http://sulla_tools:3000' },
  ) {}

  build(session: SharedWorkspaceSession, input: SharedWorkspaceSessionEnvironmentInput): Record<string, string> {
    const env: Record<string, string> = {};
    // npm reads `npm_config_*` case-insensitively, so `NPM_CONFIG_CACHE` would shadow the store's `npm_config_cache`.
    const storeKeys = new Set(Object.keys(this.sharedStoreEnv).map(key => key.toLowerCase()));
    for (const [key, value] of Object.entries(this.runtimeBase)) {
      if (storeKeys.has(key.toLowerCase())) continue;
      env[key] = this.relocate(session, value);
    }
    Object.assign(env, {
      HOME:                    session.homeDir,
      CLAUDE_CONFIG_DIR:       `${ session.homeDir }/.claude`,
      CODEX_HOME:              `${ session.homeDir }/.codex`,
      TMPDIR:                  session.tmpDir,
      TMP:                     session.tmpDir,
      TEMP:                    session.tmpDir,
      CLAUDE_CODE_TMPDIR:      session.tmpDir,
      ...AgentSessionDirectory.environment(input.secretMountPath),
      SULLA_AGENT_PROVIDER:    input.provider,
      SULLA_AGENT_MODEL:       input.model ?? '',
      SULLA_AGENT_MODE:        'transport',
      SULLA_HOST:              this.toolApi.host,
      SULLA_TOOL_API_URL:      this.toolApi.url,
      ...(input.egressEnv ?? {}),
    });
    for (const [key, value] of Object.entries(env)) this.assertEntry(key, value);
    return env;
  }

  private relocate(session: SharedWorkspaceSession, value: string): string {
    const { SANDBOX_HOME, SANDBOX_TMP } = SharedWorkspaceSessionEnvironment;
    if (value === SANDBOX_HOME || value.startsWith(`${ SANDBOX_HOME }/`)) return `${ session.homeDir }${ value.slice(SANDBOX_HOME.length) }`;
    if (value === SANDBOX_TMP || value.startsWith(`${ SANDBOX_TMP }/`)) return `${ session.tmpDir }${ value.slice(SANDBOX_TMP.length) }`;
    return value;
  }

  /** Values go to `docker exec --env K=V`: no secrets here (tokens stay in files), and nothing that breaks a line. */
  private assertEntry(key: string, value: string): void {
    if (!SharedWorkspaceSessionEnvironment.KEY.test(key)) throw new Error(`Invalid session env name ${ key }`);
    if (/[\0\r\n]/.test(value)) throw new Error(`Invalid session env value for ${ key }`);
  }
}

/**
 * Creates and removes one session's home and tmp dirs in the guest. Each
 * session gets a stable uid; only its own home and lease dirs are owner-only.
 * Paths are re-derived from the session, never taken from input, and every
 * removal is confined to `<state>/agents/sulla-wss-*`.
 */
export class SharedWorkspaceSessionDirectories {
  private static readonly SESSION_UID_MIN = 10_000;
  private static readonly SESSION_UID_MAX = 59_999;

  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly identity: GuestIdentityProvider,
  ) {}

  /** Idempotent: each session gets a stable, distinct kernel uid across wakes. */
  async prepare(session: SharedWorkspaceSession, worktreePath: string): Promise<{ homeIsNew: boolean; identity: { uid: number; gid: number } }> {
    const base = await this.identity.identity();
    const worktree = path.posix.resolve(worktreePath);
    if (path.posix.dirname(worktree) !== session.layout.worktreesDir || !/^[A-Za-z0-9_.-]+$/.test(path.posix.basename(worktree))) {
      throw new Error('Invalid shared-workspace session worktree');
    }

    const script = [
      'set -eu', 'umask 077',
      'base_uid="$1"; gid="$2"; session_id="$3"; sessions="$4"; secrets="$5"; provider_files="$6"',
      'workspace_root="$7"; state="$8"; worktrees="$9"; worktree="${10}"; container="${11}"; tree_permissions="${12}"; git_permissions="${13}"; metadata_reader="${14}"; mirror="${15}"',
      'case "$session_id" in sulla-wss-[A-Za-z0-9_-]*) ;; *) exit 73 ;; esac',
      '[ ! -L "$workspace_root" ] && [ ! -L "$state" ] && [ ! -L "$worktree" ] && [ ! -L "$sessions" ] && [ ! -L "$secrets" ] && [ ! -L "$provider_files" ] && [ -d "$worktree" ]',
      'session_dir="$sessions/$session_id"; home="$session_dir/home"',
      '[ ! -L "$session_dir" ] && [ ! -L "$home" ] && [ ! -L "$home/.claude" ] && [ ! -L "$home/.codex" ] && [ ! -L "$home/.gemini" ] && [ ! -L "$session_dir/tmp" ]',
      'new=no; [ -d "$home" ] || new=yes',
      // The parent is deliberately not listable or writable by a session. It can traverse only to its own 0700 child.
      'install -d -m 0711 -o 0 -g 0 "$secrets" "$sessions"',
      'chown 0:0 "$secrets" "$sessions"; chmod 0711 "$secrets" "$sessions"',
      // The trusted guest publisher creates provider files as the base uid;
      // keep that parent writable by it but traversable by session uids.
      'install -d -m 0711 -o "$base_uid" -g "$gid" "$provider_files"',
      'chown "$base_uid:$gid" "$provider_files"; chmod 0711 "$provider_files"',
      'install -d -m 0710 -o "$base_uid" -g "$gid" "$workspace_root" "$state"',
      'chown "$base_uid:$gid" "$workspace_root" "$state"',
      'chmod 0710 "$workspace_root" "$state"',
      'chmod 0710 "$worktrees"',
      'container_passwd=$(docker exec "$container" cat /etc/passwd)',
      'active_uids=$(docker exec "$container" sh -c '\''for status in /proc/[0-9]*/status; do [ -r "$status" ] || continue; sed -n "s/^Uid:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p" "$status"; done'\'')',
      'exec 9>>"$secrets/.session-uid-lock"; chmod 0600 "$secrets/.session-uid-lock"; flock -x 9',
      'uid_taken() {',
      '  candidate="$1"; allow_current="${2:-no}"',
      '  [ "$candidate" != "$base_uid" ] || return 0',
      '  if printf "%s\\n" "$container_passwd" | awk -F: -v uid="$candidate" '\''$3 == uid { found=1 } END { exit !found }'\''; then return 0; fi',
      '  if awk -F: -v uid="$candidate" '\''$3 == uid { found=1 } END { exit !found }'\'' /etc/passwd; then return 0; fi',
      '  if [ "$allow_current" != yes ] && printf "%s\\n" "$active_uids" | grep -qx "$candidate"; then return 0; fi',
      '  for entry in "$sessions"/sulla-wss-* "$secrets"/*; do',
      '    [ -e "$entry" ] || continue',
      '    [ "$entry" = "$session_dir" ] && continue',
      '    case "$entry" in "$secrets/$session_id".*) continue ;; esac',
      '    [ "$(stat -c %u "$entry")" = "$candidate" ] && return 0',
      '  done',
      '  return 1',
      '}',
      'session_uid=""',
      'if [ -d "$session_dir" ]; then',
      '  existing_uid=$(stat -c %u "$session_dir")',
      `  if [ "$existing_uid" -ge "${ SharedWorkspaceSessionDirectories.SESSION_UID_MIN }" ] && [ "$existing_uid" -le "${ SharedWorkspaceSessionDirectories.SESSION_UID_MAX }" ] && ! uid_taken "$existing_uid" yes; then session_uid="$existing_uid"; fi`,
      'fi',
      'candidate=' + SharedWorkspaceSessionDirectories.SESSION_UID_MIN,
      `while [ -z "$session_uid" ] && [ "$candidate" -le "${ SharedWorkspaceSessionDirectories.SESSION_UID_MAX }" ]; do`,
      '  if ! uid_taken "$candidate"; then session_uid="$candidate"; fi',
      '  candidate=$((candidate + 1))',
      'done',
      '[ -n "$session_uid" ] || { echo "No shared-workspace session uid is available" >&2; exit 73; }',
      // Probe the exact Docker exec identity before assigning any lease to it; unsupported user namespaces fail closed.
      'docker exec --user "$session_uid:$gid" "$container" /bin/true',
      // Only the private session root is created by the guest root. All nested session directories are made by their owner.
      'install -d -m 0700 -o "$session_uid" -g "$gid" "$session_dir"',
      'chown -h "$session_uid:$gid" "$session_dir"; chmod 0700 "$session_dir"',
      'docker exec --user 0:0 "$container" node -e "$tree_permissions" "$session_dir" "$session_uid" "$gid" private',
      'docker exec --user "$session_uid:$gid" "$container" sh -c '\''set -eu; umask 077; home="$1"; mkdir -p "$home/.claude" "$home/.codex" "$home/.gemini" "$home/../tmp"; chmod 0700 "$home" "$home/.claude" "$home/.codex" "$home/.gemini" "$home/../tmp"'\'' sulla-wss-session-home "$home"',
      // Keep common config, hooks, info and packed refs root-owned/read-only; sessions only share loose objects/refs/logs.
      'docker exec --user 0:0 "$container" sh -c '\''set -eu; main="$1"; base_uid="$2"; session_uid="$3"; gid="$4"; wt="$5"; lock="$6"; tree_permissions="$7"; git_permissions="$8"; metadata_reader="$9"; mirror="${10}"; exec 9>"$lock"; flock -x 9; [ ! -L "$main" ] && [ ! -L "$wt" ] && [ -d "$wt" ] || exit 73; main=$(realpath -e -- "$main"); [ -d "$main/.git" ] && [ ! -L "$main/.git" ]; git_dir=$(realpath -e -- "$main/.git"); [ -d "$git_dir/worktrees" ] && [ ! -L "$git_dir/worktrees" ] || exit 73; wt=$(realpath -e -- "$wt"); [ -f "$wt/.git" ] && [ ! -L "$wt/.git" ]; gitfile=$(node -e "$metadata_reader" "$wt/.git") || exit 73; case "$gitfile" in "gitdir: "*) admin_ref=${gitfile#gitdir: };; *) exit 73;; esac; [ -n "$admin_ref" ] || exit 73; case "/$admin_ref/" in */../*) exit 73;; esac; case "$admin_ref" in /*) admin_candidate="$admin_ref";; *) admin_candidate="$wt/$admin_ref";; esac; worktrees=$(realpath -e -- "$git_dir/worktrees"); gd=$(realpath -e -- "$admin_candidate"); case "$gd" in "$worktrees"/*) ;; *) exit 73;; esac; [ ! -L "$gd" ] && [ -d "$gd" ] && [ -f "$gd/gitdir" ] && [ ! -L "$gd/gitdir" ] || exit 73; back=$(node -e "$metadata_reader" "$gd/gitdir") || exit 73; expected=$(realpath -m -- "$wt/.git"); case "$back" in /*) back_path="$back";; *) back_path="$gd/$back";; esac; actual=$(realpath -m -- "$back_path"); [ "$actual" = "$expected" ] || exit 73; [ -f "$gd/commondir" ] && [ ! -L "$gd/commondir" ] || exit 73; common=$(node -e "$metadata_reader" "$gd/commondir") || exit 73; [ "$common" = ../.. ] && [ "$(realpath -e -- "$gd/$common")" = "$git_dir" ] || exit 73; [ ! -L /etc/gitconfig ]; [ -e /etc/gitconfig ] || install -m 0644 -o 0 -g 0 /dev/null /etc/gitconfig; chown 0:0 /etc/gitconfig; chmod 0644 /etc/gitconfig; for safe in "$mirror" "$main" "$main/.git" "$wt" "$gd"; do if ! git config --system --get-all safe.directory 2>/dev/null | grep -Fqx "$safe"; then git config --system --add safe.directory "$safe"; fi; done; marker="$(dirname "$lock")/.session-uid-git-permissions-v2"; if [ ! -e "$marker" ]; then node -e "$git_permissions" common "$git_dir" "$base_uid" "$session_uid" "$gid" "$wt"; [ -f "$git_dir/config" ] && [ ! -L "$git_dir/config" ]; git config --file "$git_dir/config" core.sharedRepository group; chown 0:0 "$git_dir/config"; chmod 0644 "$git_dir/config"; install -m 0600 -o 0 -g 0 /dev/null "$marker"; fi; node -e "$git_permissions" common-root "$git_dir" "$base_uid" "$session_uid" "$gid" "$wt"; [ -f "$git_dir/config" ] && [ ! -L "$git_dir/config" ]; git config --file "$git_dir/config" push.default current; git config --file "$git_dir/config" push.autoSetupRemote false; if git config --file "$git_dir/config" --get-all fetch.prune >/dev/null 2>&1; then git config --file "$git_dir/config" --unset-all fetch.prune; else config_status=$?; [ "$config_status" -eq 1 ] || exit "$config_status"; fi; chown 0:0 "$git_dir/config"; chmod 0644 "$git_dir/config"; node -e "$git_permissions" session "$git_dir" "$base_uid" "$session_uid" "$gid" "$wt"; node -e "$tree_permissions" "$wt" "$session_uid" "$gid" shared'\'' sulla-wss-git-permissions "$workspace_root/main" "$base_uid" "$session_uid" "$gid" "$worktree" "$state/git.lock" "$tree_permissions" "$git_permissions" "$metadata_reader" "$mirror"',
      'printf "%s %s\\n" "$new" "$session_uid"',
    ].join('\n');
    const out = await this.guest.run([
      'sudo', 'sh', '-c', script, 'sulla-wss-dirs', String(base.uid), String(base.gid), session.sessionId,
      session.roots.sessionsDir, session.roots.secretsParent, session.roots.providerFilesParent,
      session.layout.root, session.layout.stateDir, session.layout.worktreesDir, worktree, session.containerName,
      SESSION_WORKTREE_PERMISSIONS, SHARED_GIT_PERMISSIONS, WORKTREE_GIT_METADATA_READ,
      `${ CONTAINER_GIT_CACHE_ROOT }/${ session.layout.owner }/${ session.layout.name }.git`,
    ], undefined, 5 * 60_000);
    const result = /^(yes|no) ([0-9]+)$/.exec(out.trim().split('\n').pop() ?? '');
    const uid = Number(result?.[2]);
    if (!result || !Number.isSafeInteger(uid) || uid < SharedWorkspaceSessionDirectories.SESSION_UID_MIN || uid > SharedWorkspaceSessionDirectories.SESSION_UID_MAX) {
      throw new Error('Shared-workspace session uid allocation returned an invalid result');
    }
    return { homeIsNew: result[1] === 'yes', identity: { uid, gid: base.gid } };
  }

  async remove(session: SharedWorkspaceSession): Promise<void> {
    await this.removeSessionDir(session.roots.sessionsDir, path.posix.basename(session.sessionDir));
  }

  /** Also used by the sweeper for leftovers of dead holders; `name` must be a session id. */
  async removeSessionDir(sessionsDir: string, name: string): Promise<void> {
    if (!SharedWorkspaceSessionId.parse(name) || name.includes('.')) throw new Error(`Refusing to remove an unexpected session dir: ${ name }`);
    await this.guest.run(['sh', '-c',
      'set -eu; d="$1/$2"; [ -L "$d" ] && exit 73; [ -e "$d" ] || exit 0; sudo rm -rf -- "$d"',
      'sulla-wss-rm', sessionsDir, name]);
  }
}
