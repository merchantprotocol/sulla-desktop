// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { RecordingEnrichmentJobRepository } from './Repositories/RecordingEnrichmentJobRepository.js';
import { RecordingEnrichmentWriter } from './Services/RecordingEnrichmentWriter.js';
export { RecordingEnrichmentWriter } from './Services/RecordingEnrichmentWriter.js';
const run = promisify(execFile);
async function executable(candidates) {
    for (const candidate of candidates) {
        if (!candidate)
            continue;
        try {
            await access(candidate);
            return candidate;
        }
        catch { /* try the next supported location */ }
    }
}
async function runtime() {
    const whisper = await executable([
        process.env.WHISPER_CPP_BIN, '/usr/local/bin/whisper-cli', '/usr/bin/whisper-cli', '/app/bin/whisper-cli',
    ]);
    const model = await executable([
        process.env.WHISPER_CPP_MODEL, '/var/lib/sulla-files/models/ggml-tiny-q5_1.bin', '/app/models/ggml-tiny-q5_1.bin',
    ]);
    if (!whisper || !model)
        return undefined;
    const ffmpeg = await executable([process.env.FFMPEG_BIN, '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']);
    return { whisper, model, ffmpeg };
}
function seconds(value, scale = 1) {
    if (typeof value === 'string' && /^\d\d:\d\d:\d\d[,.]\d+$/.test(value)) {
        const [hours, minutes, tail] = value.replace(',', '.').split(':');
        return Number(hours) * 3_600 + Number(minutes) * 60 + Number(tail);
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric))
        return 0;
    return numeric / scale;
}
function normalize(raw) {
    const source = raw?.transcription ?? raw?.segments ?? [];
    return source.map((entry) => ({
        start: entry?.timestamps?.from !== undefined ? seconds(entry.timestamps.from, 1_000) : entry?.t0 !== undefined ? seconds(entry.t0, 100) : seconds(entry?.start),
        end: entry?.timestamps?.to !== undefined ? seconds(entry.timestamps.to, 1_000) : entry?.t1 !== undefined ? seconds(entry.t1, 100) : seconds(entry?.end),
        text: String(entry?.text ?? entry?.offsets?.text ?? '').trim(),
    })).filter((entry) => entry.text);
}
function title(text) {
    const cleaned = text.replace(/\s+/g, ' ').replace(/^[\s.,!?;:-]+/, '').trim();
    if (!cleaned)
        return 'Recording';
    return cleaned.split(' ').slice(0, 9).join(' ').replace(/[.,!?;:]+$/, '');
}
function chapters(segments) {
    if (!segments.length)
        return [];
    const groups = [];
    for (const segment of segments) {
        const current = groups.at(-1);
        if (!current || segment.start - current.start >= 90)
            groups.push({ start: segment.start, end: segment.end, text: segment.text });
        else {
            current.end = segment.end;
            current.text += ` ${segment.text}`;
        }
    }
    return groups.map(group => ({ start: Math.round(group.start), end: Math.max(Math.round(group.end), Math.round(group.start) + 1), title: title(group.text) }));
}
/**
 * Persisted recording enrichment queue. The Files image ships a pinned local
 * whisper.cpp runtime and model; explicit overrides remain available for
 * operators that want a larger model.
 */
export class RecordingEnrichmentQueue {
    filesRoot;
    jobs;
    writer;
    timer;
    running = false;
    stopped = false;
    activeJob = null;
    get diagnosticJob() { return this.activeJob; }
    constructor(db, filesRoot, jobs = new RecordingEnrichmentJobRepository(db), writer = RecordingEnrichmentWriter.forPool(db)) {
        this.filesRoot = filesRoot;
        this.jobs = jobs;
        this.writer = writer;
    }
    async start() {
        this.stopped = false;
        await this.jobs.requeueInterrupted();
        if (await runtime())
            await this.jobs.releaseWaitingForRuntime();
        this.timer = setInterval(() => this.drain().catch(error => console.error('[SullaFiles] recording enrichment failed', error)), 2_000);
        this.timer.unref();
        this.wake();
    }
    async close() { this.stopped = true; if (this.timer)
        clearInterval(this.timer); while (this.running)
        await new Promise(resolve => setTimeout(resolve, 10)); }
    wake() { setTimeout(() => this.drain().catch(error => console.error('[SullaFiles] recording enrichment failed', error)), 0).unref(); }
    async drain() {
        if (this.stopped || this.running)
            return;
        this.running = true;
        try {
            while (!this.stopped && await this.processOne()) { /* drain persisted jobs */ }
        }
        finally {
            this.running = false;
        }
    }
    async processOne() {
        const job = await this.jobs.claimNext();
        if (!job)
            return false;
        this.activeJob = String(job.file_id);
        const tools = await runtime();
        if (!tools) {
            await this.jobs.parkWaitingForRuntime(job.version_id);
            this.activeJob = null;
            return true;
        }
        let temp = '';
        try {
            const file = await this.jobs.findFile(job.file_id);
            if (!file || file.deleted_at || file.current_version_id !== job.version_id) {
                await this.jobs.deleteJob(job.version_id);
                return true;
            }
            temp = await mkdtemp(join(tmpdir(), 'sulla-files-whisper-'));
            const input = join(this.filesRoot, file.path);
            const stem = input.slice(0, -extname(input).length);
            const mic = `${stem}-mic.webm`;
            let source = input;
            try {
                await access(mic);
                source = mic;
            }
            catch { /* screen recordings can contain their own audio */ }
            let audio = source;
            if (extname(source).toLowerCase() !== '.wav') {
                if (!tools.ffmpeg)
                    throw new Error('ffmpeg is required to decode this recording');
                audio = join(temp, 'audio.wav');
                await run(tools.ffmpeg, ['-y', '-i', source, '-ar', '16000', '-ac', '1', audio], { timeout: 30 * 60_000, maxBuffer: 1024 * 1024 });
            }
            const output = join(temp, 'transcript');
            await run(tools.whisper, ['-m', tools.model, '-f', audio, '-oj', '-of', output], { timeout: 60 * 60_000, maxBuffer: 4 * 1024 * 1024 });
            const raw = JSON.parse(await readFile(`${output}.json`, 'utf8'));
            const transcript = normalize(raw);
            const chapterList = chapters(transcript);
            const duration = transcript.at(-1)?.end ?? null;
            const language = raw?.result?.language ?? raw?.language ?? null;
            const outcome = await this.writer.persist({
                fileId: file.id, versionId: job.version_id, language, transcript, chapters: chapterList, duration,
            });
            if (outcome === 'stored')
                console.log(`[SullaFiles] enriched recording ${basename(file.path)} with ${transcript.length} transcript segments and ${chapterList.length} chapters`);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const terminal = job.attempts >= 3;
            await this.jobs.scheduleRetry(job.version_id, terminal ? 'failed' : 'pending', message.slice(0, 500));
        }
        finally {
            this.activeJob = null;
            if (temp)
                await rm(temp, { recursive: true, force: true }).catch(() => undefined);
        }
        return true;
    }
}
