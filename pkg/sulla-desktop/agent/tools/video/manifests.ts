// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

const category = 'video';
const segment = { type: 'object' as const, properties: { start: { type: 'number' as const, description: 'Start time in seconds.' }, end: { type: 'number' as const, description: 'End time in seconds.' } } };
const punch = { type: 'object' as const, properties: { start: { type: 'number' as const }, end: { type: 'number' as const }, zoom: { type: 'number' as const } } };
const item = { type: 'object' as const, properties: {
  type: { type: 'enum' as const, enum: ['text', 'lower_third', 'logo', 'end_card'] }, text: { type: 'string' as const, optional: true }, image: { type: 'string' as const, optional: true },
  start: { type: 'number' as const }, end: { type: 'number' as const }, position: { type: 'any' as const, optional: true }, style: { type: 'object' as const, optional: true }, duration: { type: 'number' as const, optional: true },
} };

export const videoToolManifests: ToolManifest[] = [
  {
    name: 'list_recordings', category, operationTypes: ['read'],
    description: `List Capture Studio sessions newest first, including status, tracks, codecs, offsets, event counts and legacy flat recordings. Example: sulla video/list_recordings '{"root":"/mnt/sulla-files/Recordings","limit":20}'`,
    schemaDef: { root: { type: 'string', optional: true, default: '/mnt/sulla-files/Recordings', description: 'Recordings root. Defaults to the built-in Recordings mount.' }, limit: { type: 'number', optional: true, default: 100, description: 'Maximum sessions, capped at 500.' }, includeLegacy: { type: 'boolean', optional: true, default: true, description: 'Include legacy flat Recording files.' }, includeEvents: { type: 'boolean', optional: true, default: false, description: 'Include the full event array as well as event counts.' } },
    loader: () => import('./workers/list_recordings'), executionTarget: 'agent-local',
  },
  {
    name: 'probe', category, operationTypes: ['read'],
    description: `Probe media streams, duration, container, codecs, rotation, frame rate and audio loudness. Example: sulla video/probe '{"input":"/mnt/sulla-files/Recordings/session/screen.mp4"}'`,
    schemaDef: { input: { type: 'string', description: 'Readable media file path.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit reading an unfinished Capture Studio session.' } },
    loader: () => import('./workers/probe'), executionTarget: 'agent-local',
  },
  {
    name: 'transcribe', category, operationTypes: ['execute'], sideEffect: 'write',
    description: `Transcribe audio locally with whisper.cpp and return timestamped JSON plus .txt and .srt files. Example: sulla video/transcribe '{"input":"/mnt/sulla-files/Recordings/session/screen.mp4","language":"en"}'`,
    schemaDef: { input: { type: 'string', description: 'Readable media path.' }, language: { type: 'string', optional: true, default: 'en', description: 'Whisper language code.' }, wordTimestamps: { type: 'boolean', optional: true, default: true, description: 'Include token/word timestamps when the model emits them.' }, output: { type: 'string', optional: true, description: 'Transcript JSON output path; text and SRT are written beside it.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/transcribe'), executionTarget: 'agent-local',
  },
  {
    name: 'frames', category, operationTypes: ['execute'], sideEffect: 'write',
    description: `Extract still frames at explicit times or evenly spaced intervals. Example: sulla video/frames '{"input":"clip.mp4","times":[0,5,10],"width":1280}'`,
    schemaDef: { input: { type: 'string', description: 'Readable video path.' }, times: { type: 'array', optional: true, items: { type: 'number' }, description: 'Specific timestamps in seconds.' }, every: { type: 'number', optional: true, description: 'Extract every N seconds instead of count-based sampling.' }, count: { type: 'number', optional: true, default: 5, description: 'Evenly spaced frame count when times/every are omitted.' }, width: { type: 'number', optional: true, default: 1280, description: 'Maximum still width.' }, output: { type: 'string', optional: true, description: 'Output filename prefix or path; numbered JPEGs are written.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/frames'), executionTarget: 'agent-local',
  },
  {
    name: 'contact_sheet', category, operationTypes: ['execute'], sideEffect: 'write',
    description: `Create a tiled JPEG contact sheet with timecodes drawn on each frame. Example: sulla video/contact_sheet '{"input":"clip.mp4","columns":4,"rows":3}'`,
    schemaDef: { input: { type: 'string', description: 'Readable video path.' }, columns: { type: 'number', optional: true, default: 4, description: 'Sheet columns (1–12).' }, rows: { type: 'number', optional: true, default: 3, description: 'Sheet rows (1–12).' }, width: { type: 'number', optional: true, default: 1280, description: 'Contact sheet width.' }, output: { type: 'string', optional: true, description: 'Contact sheet JPEG path.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/contact_sheet'), executionTarget: 'agent-local',
  },
  {
    name: 'trim', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Trim a time range into a new MP4; accurate mode re-encodes around keyframes. Example: sulla video/trim '{"input":"clip.mp4","start":12,"end":48,"accurate":true}'`,
    schemaDef: { input: { type: 'string', description: 'Readable media path.' }, start: { type: 'number', description: 'Start time in seconds.' }, end: { type: 'number', optional: true, description: 'End time in seconds; provide end or duration.' }, duration: { type: 'number', optional: true, description: 'Length in seconds; provide end or duration.' }, accurate: { type: 'boolean', optional: true, default: true, description: 'Accurate decode-and-reencode trim; false uses stream copy.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/trim'), executionTarget: 'agent-local',
  },
  {
    name: 'cut', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Keep or remove time ranges and write an edit-decision-list JSON beside the result. Example: sulla video/cut '{"input":"clip.mp4","segments":[{"start":2,"end":5}],"mode":"remove"}'`,
    schemaDef: { input: { type: 'string' }, segments: { type: 'array', items: segment, description: 'Time ranges in seconds.' }, mode: { type: 'enum', enum: ['keep', 'remove'], optional: true, default: 'keep', description: 'Whether listed ranges are kept or removed.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/cut'), executionTarget: 'agent-local',
  },
  {
    name: 'concat', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Join videos or the source segments in a cut EDL, normalizing codecs before concatenation. Example: sulla video/concat '{"inputs":["part1.mp4","part2.mp4"]}'`,
    schemaDef: { inputs: { type: 'array', optional: true, items: { type: 'string' }, description: 'Input videos in order; alternatively provide segmentList.' }, segmentList: { type: 'string', optional: true, description: 'Path to an EDL JSON emitted by cut.' }, crossfade: { type: 'number', optional: true, default: 0, description: 'Optional fade overlap in seconds; 0 disables crossfade.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/concat'), executionTarget: 'agent-local',
  },
  {
    name: 'sync_audio', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Mux a mic track to a video, using the manifest startOffset difference when available and trimming/delaying audio to the video duration. Example: sulla video/sync_audio '{"video":"screen.mp4","audio":"mic.wav","offsetMs":300}'`,
    schemaDef: { video: { type: 'string', description: 'Video file path.' }, audio: { type: 'string', optional: true, description: 'Mic/audio file; omitted when a manifest with a mic track is provided.' }, offsetMs: { type: 'number', optional: true, description: 'Audio start offset relative to video, milliseconds; default is manifest-derived or zero.' }, manifest: { type: 'string', optional: true, description: 'Capture manifest path; auto-discovered beside the video when omitted.' }, replaceAudio: { type: 'boolean', optional: true, default: true, description: 'Replace original audio; false retains original and adds mic audio.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/sync_audio'), executionTarget: 'agent-local',
  },
  {
    name: 'clean_audio', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Denoise and two-pass loudnorm audio, then remeasure the output and fail if it misses the target by more than 1 LU. Example: sulla video/clean_audio '{"input":"sync.mp4","denoise":"arnndn","targetLufs":-14}'`,
    schemaDef: { input: { type: 'string', description: 'Audio or video path with an audio stream.' }, denoise: { type: 'enum', enum: ['arnndn', 'afftdn', 'none'], optional: true, default: 'arnndn', description: 'Noise reduction algorithm.' }, targetLufs: { type: 'number', optional: true, default: -14, description: 'Integrated loudness target.' }, truePeak: { type: 'number', optional: true, default: -1, description: 'True peak ceiling in dBTP.' }, lra: { type: 'number', optional: true, default: 11, description: 'Loudness range target.' }, highpass: { type: 'number', optional: true, default: 80, description: 'High-pass cutoff Hz; set 0 to disable.' }, output: { type: 'string', optional: true, description: 'Processed file destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/clean_audio'), executionTarget: 'agent-local',
  },
  {
    name: 'reframe', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Crop and scale to an aspect ratio, optionally adding zoom punches. Face focus falls back to center when unavailable. Example: sulla video/reframe '{"input":"clip.mp4","aspect":"9:16","focus":"center"}'`,
    schemaDef: { input: { type: 'string' }, aspect: { type: 'string', optional: true, default: '16:9', description: 'Aspect ratio such as 16:9 or 9:16; width+height override it.' }, width: { type: 'number', optional: true, description: 'Output width; provide with height.' }, height: { type: 'number', optional: true, description: 'Output height; provide with width.' }, focus: { type: 'any', optional: true, description: 'center, face (center fallback), or normalized {x,y} coordinates in 0..1.' }, punchIn: { type: 'array', optional: true, items: punch, description: 'Optional time ranges and zoom factors.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/reframe'), executionTarget: 'agent-local',
  },
  {
    name: 'remove_or_blur_background', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Apply the local segmentation runtime to blur, remove or replace the background while restoring source audio. Example: sulla video/remove_or_blur_background '{"input":"clip.mp4","mode":"blur","blur":18}'`,
    schemaDef: { input: { type: 'string', description: 'Readable video path.' }, mode: { type: 'enum', enum: ['blur', 'remove', 'replace'], description: 'Background action.' }, background: { type: 'string', optional: true, description: 'Replacement image path or #RRGGBB color.' }, blur: { type: 'number', optional: true, default: 18, description: 'Blur amount.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/remove_or_blur_background'), executionTarget: 'agent-local',
  },
  {
    name: 'captions', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Create readable SRT captions from transcript JSON or media; optionally burn them into video with safe escaping for spaces, quotes and emoji paths. Example: sulla video/captions '{"input":"transcript.json","video":"clip.mp4","burnIn":true}'`,
    schemaDef: { input: { type: 'string', description: 'Transcript JSON or media file path.' }, output: { type: 'string', optional: true, description: 'SRT destination; burned video is emitted separately.' }, burnIn: { type: 'boolean', optional: true, default: false, description: 'Burn captions into video.' }, video: { type: 'string', optional: true, description: 'Video path when input is transcript JSON.' }, style: { type: 'object', optional: true, properties: { font: { type: 'string', optional: true }, size: { type: 'number', optional: true }, color: { type: 'string', optional: true }, outline: { type: 'number', optional: true }, position: { type: 'string', optional: true } } }, maxCharsPerLine: { type: 'number', optional: true, default: 42, description: 'Maximum characters in a subtitle line.' }, maxLines: { type: 'number', optional: true, default: 2, description: 'Maximum subtitle lines per caption.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/captions'), executionTarget: 'agent-local',
  },
  {
    name: 'overlay', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Add timed text, lower thirds, logos or end cards. Example: sulla video/overlay '{"input":"clip.mp4","items":[{"type":"text","text":"Hello","start":0,"end":4,"position":"center"}]}'`,
    schemaDef: { input: { type: 'string' }, items: { type: 'array', items: item, description: 'Timed overlay items; logo requires image, text/lower_third/end_card require text.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/overlay'), executionTarget: 'agent-local',
  },
  {
    name: 'export', category, operationTypes: ['update'], sideEffect: 'write',
    description: `Export H.264/AAC with correct dimensions and faststart; youtube_1080p outputs 1920x1080, vertical outputs 1080x1920, web_preview outputs 1280x720. Example: sulla video/export '{"input":"clip.mp4","preset":"youtube_1080p"}'`,
    schemaDef: { input: { type: 'string' }, preset: { type: 'enum', enum: ['youtube_1080p', 'vertical_1080x1920', 'web_preview'], optional: true, default: 'youtube_1080p', description: 'Output encoding preset.' }, output: { type: 'string', optional: true, description: 'MP4 destination.' }, allowInProgress: { type: 'boolean', optional: true, default: false, description: 'Permit an unfinished Capture Studio session.' } },
    loader: () => import('./workers/export'), executionTarget: 'agent-local',
  },
];
