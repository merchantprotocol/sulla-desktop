// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MediaCommandRunner, VideoContainerExecutionError, type MediaCommandOptions } from './MediaCommandRunner';

export interface MediaFileInfo {
  size: number;
  mtimeMs: number;
  isFile: boolean;
  isDirectory: boolean;
}

export interface MediaFileIdentity {
  dev: number;
  ino: number;
  size: number;
}

export interface MediaDirectoryEntry {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
}

const FILE_OPERATION_SCRIPT = String.raw`
const fs=require('node:fs'),path=require('node:path');
let input='';
process.stdin.on('data',chunk=>input+=chunk).on('end',()=>{
  try {
    const args=JSON.parse(input), target=String(args.path||''), resolved=target?path.resolve(target):'';
    let value;
    switch(args.operation){
      case 'cwd': value=process.cwd(); break;
      case 'resolve': value=path.resolve(target); break;
      case 'environment': value=process.env[String(args.name||'')]||null; break;
      case 'access': fs.accessSync(resolved,fs.constants.R_OK); value=true; break;
      case 'stat': { const info=fs.statSync(resolved); value={size:info.size,mtimeMs:info.mtimeMs,isFile:info.isFile(),isDirectory:info.isDirectory()}; break; }
      case 'exists': { try { fs.lstatSync(resolved); value=true; } catch(error) { if(error&&error.code==='ENOENT') value=false; else throw error; } break; }
      case 'statfs': { const info=fs.statfsSync(resolved); value={bavail:info.bavail,bsize:info.bsize}; break; }
      case 'mkdir': fs.mkdirSync(resolved,{recursive:true}); value=true; break;
      case 'read': value=fs.readFileSync(resolved,'utf8'); break;
      case 'write': fs.mkdirSync(path.dirname(resolved),{recursive:true}); fs.writeFileSync(resolved,String(args.content??''),'utf8'); value=true; break;
      case 'rm': for(const file of args.paths||[]) fs.rmSync(path.resolve(String(file)),{force:true}); value=true; break;
      case 'rename': fs.renameSync(path.resolve(String(args.source)),path.resolve(String(args.destination))); value=true; break;
      case 'publish': {
        const source=path.resolve(String(args.source)), destination=path.resolve(String(args.destination)), info=fs.lstatSync(source);
        fs.linkSync(source,destination);
        try { fs.unlinkSync(source); } catch {}
        value={dev:info.dev,ino:info.ino,size:info.size}; break;
      }
      case 'removeIfMatches': {
        try {
          const info=fs.lstatSync(resolved);
          if(info.dev===Number(args.dev)&&info.ino===Number(args.ino)&&info.size===Number(args.size)){fs.unlinkSync(resolved);value=true;}else value=false;
        } catch(error) { if(error&&error.code==='ENOENT') value=false; else throw error; }
        break;
      }
      case 'lockAcquire': {
        const token=String(args.token||''), staleAfterMs=Math.max(0,Number(args.staleAfterMs)||0);
        const create=()=>{try{fs.writeFileSync(resolved,JSON.stringify({token}),{flag:'wx',mode:0o600});return true;}catch(error){if(error&&error.code==='EEXIST')return false;try{fs.rmSync(resolved,{force:true});}catch{}throw error;}};
        if(create()){value=true;break;}
        let snapshotStat, snapshotToken;
        try{snapshotStat=fs.statSync(resolved);try{snapshotToken=JSON.parse(fs.readFileSync(resolved,'utf8')).token;}catch{snapshotToken=null;}}catch(error){if(error&&error.code==='ENOENT'){value=create();break;}throw error;}
        if(Date.now()-snapshotStat.mtimeMs<=staleAfterMs){value=false;break;}
        const reclaimPath=`${resolved}.reclaim`, reclaimToken=String(args.token||''), reclaimStaleAfterMs=10_000;
        const acquireReclaim=()=>{
          try{fs.writeFileSync(reclaimPath,JSON.stringify({token:reclaimToken}),{flag:'wx',mode:0o600});return true;}
          catch(error){
            if(!(error&&error.code==='EEXIST'))throw error;
            let reclaimStat;
            try{reclaimStat=fs.statSync(reclaimPath);}catch(statError){if(statError&&statError.code==='ENOENT')return false;throw statError;}
            if(Date.now()-reclaimStat.mtimeMs<=reclaimStaleAfterMs)return false;
            try{
              const currentReclaimStat=fs.statSync(reclaimPath);
              if(currentReclaimStat.dev!==reclaimStat.dev||currentReclaimStat.ino!==reclaimStat.ino||currentReclaimStat.mtimeMs!==reclaimStat.mtimeMs||Date.now()-currentReclaimStat.mtimeMs<=reclaimStaleAfterMs)return false;
              fs.unlinkSync(reclaimPath);
            }catch(reclaimError){if(reclaimError&&reclaimError.code==='ENOENT')return false;throw reclaimError;}
            try{fs.writeFileSync(reclaimPath,JSON.stringify({token:reclaimToken}),{flag:'wx',mode:0o600});return true;}
            catch(retryError){if(retryError&&retryError.code==='EEXIST')return false;throw retryError;}
          }
        };
        if(!acquireReclaim()){value=false;break;}
        try{
          let currentStat,currentToken;
          try{currentStat=fs.statSync(resolved);try{currentToken=JSON.parse(fs.readFileSync(resolved,'utf8')).token;}catch{currentToken=null;}}
          catch(currentError){if(currentError&&currentError.code==='ENOENT'){value=create();break;}throw currentError;}
          if(currentStat.mtimeMs!==snapshotStat.mtimeMs||currentToken!==snapshotToken||Date.now()-currentStat.mtimeMs<=staleAfterMs){value=false;break;}
          fs.unlinkSync(resolved);value=create();
        }catch(error){if(error&&error.code==='ENOENT'){value=create();break;}throw error;}
        finally{
          try{if(JSON.parse(fs.readFileSync(reclaimPath,'utf8')).token===reclaimToken)fs.unlinkSync(reclaimPath);}catch(error){if(!(error&&error.code==='ENOENT'))throw error;}
        }
        break;
      }
      case 'lockRefresh': {
        try{const owner=JSON.parse(fs.readFileSync(resolved,'utf8'));if(owner.token!==String(args.token||'')){value=false;break;}const now=new Date();fs.utimesSync(resolved,now,now);value=true;}
        catch(error){if(error&&error.code==='ENOENT'){value=false;break;}throw error;}
        break;
      }
      case 'lockRelease': {
        try{const owner=JSON.parse(fs.readFileSync(resolved,'utf8'));if(owner.token===String(args.token||''))fs.unlinkSync(resolved);value=true;}
        catch(error){if(error&&error.code==='ENOENT'){value=true;break;}throw error;}
        break;
      }
      case 'readdir': value=fs.readdirSync(resolved,{withFileTypes:true}).map(entry=>({name:entry.name,isFile:entry.isFile(),isDirectory:entry.isDirectory()})); break;
      case 'recordingManifest': {
        let directory=path.dirname(resolved), recording=false;
        for(let depth=0;depth<5;depth+=1){
          try { const manifest=JSON.parse(fs.readFileSync(path.join(directory,'manifest.json'),'utf8')); if(manifest.status==='recording'){recording=true;break;} } catch {}
          const parent=path.dirname(directory); if(parent===directory) break; directory=parent;
        }
        value=recording; break;
      }
      case 'wavDuration': {
        // Walk RIFF chunks: ffmpeg and browsers write LIST/fact chunks, so fmt and data are not at fixed offsets.
        const fd=fs.openSync(resolved,'r'), size=fs.fstatSync(fd).size, head=Buffer.alloc(12), chunk=Buffer.alloc(8), fmt=Buffer.alloc(16);
        let sampleRate=0, blockAlign=0, dataSize=-1;
        try {
          if(fs.readSync(fd,head,0,12,0)<12||head.toString('latin1',0,4)!=='RIFF'||head.toString('latin1',8,12)!=='WAVE') throw new Error('not a RIFF WAVE file');
          for(let offset=12; offset+8<=size && dataSize<0;){
            fs.readSync(fd,chunk,0,8,offset);
            const id=chunk.toString('latin1',0,4), length=chunk.readUInt32LE(4);
            if(id==='fmt '){ if(length<16||offset+8+length>size||fs.readSync(fd,fmt,0,16,offset+8)<16) throw new Error('truncated WAV fmt chunk'); sampleRate=fmt.readUInt32LE(4); blockAlign=fmt.readUInt16LE(12); }
            else if(id==='data'){
              // Only 0xFFFFFFFF means "size unknown" (streamed writer); a finite size past EOF is a truncated file.
              if(length===0xFFFFFFFF) dataSize=size-offset-8;
              else if(offset+8+length>size) throw new Error('truncated WAV data chunk ('+length+' bytes declared, '+(size-offset-8)+' present)');
              else dataSize=length;
            }
            offset+=8+length+(length%2);
          }
        } finally { fs.closeSync(fd); }
        if(dataSize<0) throw new Error('WAV file has no data chunk');
        value=sampleRate&&blockAlign?dataSize/(sampleRate*blockAlign):0; break;
      }
      case 'hasFaststart': {
        const fd=fs.openSync(resolved,'r'), head=Buffer.alloc(4*1024*1024); let count=0;
        try { count=fs.readSync(fd,head,0,head.length,0); } finally { fs.closeSync(fd); }
        const text=head.subarray(0,count).toString('latin1'), moov=text.indexOf('moov'), mdat=text.indexOf('mdat');
        value=moov>=0&&(mdat<0||moov<mdat); break;
      }
      default: throw new Error('Unsupported media filesystem operation');
    }
    process.stdout.write(JSON.stringify({ok:true,value}));
  } catch(error) {
    process.stdout.write(JSON.stringify({ok:false,code:error&&error.code||'ERR_MEDIA_FILE',message:error instanceof Error?error.message:String(error)}));
  }
});`;

interface FileOperationResult<T> { ok: boolean; value?: T; code?: string; message?: string }
type FileSystemOptions = MediaCommandOptions;

/** Executes every video filesystem operation in the selected agent container (or explicitly requested VM). */
export class ContainerMediaFileSystem {
  constructor(private readonly commands = new MediaCommandRunner()) {}

  async cwd(options?: FileSystemOptions): Promise<string> { return this.operation<string>('cwd', {}, options); }
  async resolve(filePath: string, options?: FileSystemOptions): Promise<string> { return this.operation<string>('resolve', { path: filePath }, options); }
  async environment(name: string, options?: FileSystemOptions): Promise<string | null> { return this.operation<string | null>('environment', { name }, options); }
  async access(filePath: string, options?: FileSystemOptions): Promise<void> { await this.operation<boolean>('access', { path: filePath }, options); }
  async stat(filePath: string, options?: FileSystemOptions): Promise<MediaFileInfo> { return this.operation<MediaFileInfo>('stat', { path: filePath }, options); }
  async exists(filePath: string, options?: FileSystemOptions): Promise<boolean> { return this.operation<boolean>('exists', { path: filePath }, options); }
  async statfs(filePath: string, options?: FileSystemOptions): Promise<{ bavail: number; bsize: number }> { return this.operation('statfs', { path: filePath }, options); }
  async mkdir(directory: string, options?: FileSystemOptions): Promise<void> { await this.operation<boolean>('mkdir', { path: directory }, options); }
  async readFile(filePath: string, options?: FileSystemOptions): Promise<string> { return this.operation<string>('read', { path: filePath }, options); }
  async writeFile(filePath: string, content: string, options?: FileSystemOptions): Promise<void> { await this.operation<boolean>('write', { path: filePath, content }, options); }
  async remove(paths: string[], options?: FileSystemOptions): Promise<void> { await this.operation<boolean>('rm', { paths }, options); }
  async rename(source: string, destination: string, options?: FileSystemOptions): Promise<void> { await this.operation<boolean>('rename', { source, destination }, options); }
  async publish(source: string, destination: string, options?: FileSystemOptions): Promise<MediaFileIdentity> { return this.operation<MediaFileIdentity>('publish', { source, destination }, options); }
  async removeIfMatches(filePath: string, identity: MediaFileIdentity, options?: FileSystemOptions): Promise<boolean> { return this.operation<boolean>('removeIfMatches', { path: filePath, ...identity }, options); }
  async acquireLock(lockPath: string, token: string, staleAfterMs: number, options?: FileSystemOptions): Promise<boolean> { return this.operation<boolean>('lockAcquire', { path: lockPath, token, staleAfterMs }, options); }
  async refreshLock(lockPath: string, token: string, options?: FileSystemOptions): Promise<boolean> { return this.operation<boolean>('lockRefresh', { path: lockPath, token }, options); }
  async releaseLock(lockPath: string, token: string, options?: FileSystemOptions): Promise<void> { await this.operation<boolean>('lockRelease', { path: lockPath, token }, options); }
  async readdir(directory: string, options?: FileSystemOptions): Promise<MediaDirectoryEntry[]> { return this.operation<MediaDirectoryEntry[]>('readdir', { path: directory }, options); }
  async hasRecordingManifest(filePath: string, options?: FileSystemOptions): Promise<boolean> { return this.operation<boolean>('recordingManifest', { path: filePath }, options); }
  async wavDuration(filePath: string, options?: FileSystemOptions): Promise<number> { return this.operation<number>('wavDuration', { path: filePath }, options); }
  async hasFaststart(filePath: string, options?: FileSystemOptions): Promise<boolean> { return this.operation<boolean>('hasFaststart', { path: filePath }, options); }

  private async operation<T>(operation: string, values: Record<string, unknown>, options: FileSystemOptions = {}): Promise<T> {
    const command = await this.commands.run('node', ['-e', FILE_OPERATION_SCRIPT], {
      ...options,
      stdin: JSON.stringify({ operation, ...values }),
      timeoutMs: options.timeoutMs ?? 120_000,
      maxOutputChars: options.maxOutputChars ?? 2_000_000,
    });
    let result: FileOperationResult<T>;
    const outputLines = command.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const finalOutputLine = outputLines[outputLines.length - 1];
    try { result = JSON.parse(finalOutputLine ?? '') as FileOperationResult<T>; } catch {
      throw new Error(command.stderr || command.stdout || 'Container media filesystem returned invalid JSON');
    }
    if (command.exitCode !== 0 || !result.ok) {
      const message = operation === 'publish' && result.code === 'EEXIST'
        ? `Output already exists: ${ String(values.destination) }. Choose a new output path; this tool never overwrites.`
        : result.message || command.stderr || 'Container media filesystem operation failed';
      const error = new Error(message) as NodeJS.ErrnoException;
      if (result.code) error.code = result.code;
      if (error.code === 'ERR_VIDEO_CONTAINER_REQUIRED' || error.message.includes('video tools run only inside an agent container')) throw new VideoContainerExecutionError();
      throw error;
    }
    return result.value as T;
  }
}
