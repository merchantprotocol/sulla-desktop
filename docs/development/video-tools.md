# Video tools

The `video` category runs against media binaries inside the calling agent's
container. It does not execute on the Mac; if no agent-container binding is
available, every video tool fails with `video tools run only inside an agent
container` instead of falling back to host paths. Set `target:"vm"` only when
you explicitly want a tool to run against the Sulla VM. Paths always belong to
the selected execution target; a host path supplied to the default container
target is never read from the Mac. `list_recordings` defaults to
`/mnt/sulla-files/Recordings` inside the selected target. Runtime assets are expected under
`/opt/sulla-media`; set `SULLA_MEDIA_HOME` only when an agent image uses another
mounted media root. A missing binary/model reports that the agent image is too
old instead of attempting an install.

Every tool returns JSON with `ok`, output paths, verification data and warnings.
Unless a tool has a read-only result, outputs default to the caller's
`video-out/` directory inside the selected target. All file paths are passed as
argument-array values rather than shell text, so spaces and emoji filenames are
supported without shell injection.

## Examples

```sh
sulla video/list_recordings '{"root":"/mnt/sulla-files/Recordings","limit":20}'
sulla video/probe '{"input":"/mnt/sulla-files/Recordings/session/screen.mp4"}'
sulla video/transcribe '{"input":"clip.mp4","language":"en","wordTimestamps":true}'
sulla video/frames '{"input":"clip.mp4","times":[0,5,10],"width":1280}'
sulla video/contact_sheet '{"input":"clip.mp4","columns":4,"rows":3}'
sulla video/trim '{"input":"clip.mp4","start":12,"end":48,"accurate":true}'
sulla video/cut '{"input":"clip.mp4","segments":[{"start":2,"end":5}],"mode":"remove"}'
sulla video/concat '{"inputs":["part1.mp4","part2.mp4"]}'
sulla video/sync_audio '{"video":"screen.mp4","audio":"mic.wav","offsetMs":300}'
sulla video/clean_audio '{"input":"synced.mp4","denoise":"arnndn","targetLufs":-14,"truePeak":-1}'
sulla video/reframe '{"input":"clip.mp4","aspect":"9:16","focus":"center"}'
sulla video/remove_or_blur_background '{"input":"clip.mp4","mode":"blur","blur":18}'
sulla video/captions '{"input":"transcript.json","video":"clip.mp4","burnIn":true,"output":"captioned.mp4","srtOutput":"captions.srt"}'
sulla video/overlay '{"input":"clip.mp4","items":[{"type":"lower_third","text":"Jane Doe","subtext":"Founder, Example Co","start":1,"end":6}]}'
sulla video/export '{"input":"clip.mp4","preset":"youtube_1080p"}'
```

`clean_audio` denoises and gently compresses speech, then applies a measured gain
through a limiter (1 dB under `truePeak`), remeasuring until integrated loudness
is within 0.4 LU of the target (up to 4 tries). It fails when the final file is
more than 1 LU from the requested target or more than 0.5 dB over `truePeak`.
Intermediates use unique temp names and only files the call created are
removed. `lra` is deprecated and ignored (reported back as `measuredLra`).
Video length is preserved even when the audio stream ends early. Loudness readings use the last
ebur128 summary, because ffmpeg 5.x prints an empty first one (-70 LUFS).

`captions` writes the SRT to `output` unless `burnIn` is true; then `output` is
the burned MP4 and `srtOutput` (optional) is the SRT. SRT destinations must end
in `.srt`; a legacy `burnIn` call with a `.srt` `output` still writes the SRT
there (the video goes to `video-out/`, with a deprecation warning). Burned captions are sized at ~5% of frame height, sit in
the bottom 7% safe margin, and never exceed `maxLines` (libass auto-wrap is off;
`maxCharsPerLine` is capped to what fits the frame width). `overlay`
`lower_third` draws name over optional `subtext` on a translucent panel at the
bottom-left of the title-safe area, above the caption zone; long text shrinks
to fit the safe width, then ellipsizes.

`remove_or_blur_background` is synchronous and has a 30-minute tool deadline.
Before segmentation it probes the video and estimates work at a conservative
~4 processed frames/second for 1080p (measured 6.1 fps before and ~7.6 fps after
the segmenter speedup on a 2-core agent container), adjusting for source frame
rate and larger pixel dimensions; a video
with unknown duration skips the estimate. Jobs estimated above 27 minutes fail early; trim the source
into shorter parts with `sulla video/trim`, process each part, then join the outputs
with `sulla video/concat`. A concurrent background-removal call targeting the same
output path is refused. Segmentation and muxing use unique temporary files in
the output directory; only a verified result is published, and the tool never
overwrites. An existing destination (including one created during processing)
is an error.
For either execution target, cancellation/deadline kills the media
process group and removes temporary outputs. The same-output lock is renewed
every 30 seconds and a stale lock is reclaimed after 120 seconds without a
renewal.

The tool runs `sulla-segment` with the bundled venv Python
(`/opt/sulla-media/venv/bin/python3`), never the system `python3`. `sync_audio`
uses the mic/video `startOffset` difference from the capture manifest when the
caller omits `offsetMs`. `cut` writes an adjacent `.edl.json`, and `concat` can
consume that EDL through `segmentList`.

`export` verifies the requested resolution, H.264/AAC codecs, MP4 faststart
layout, and output loudness. For `youtube_1080p`, the target is 1920×1080,
H.264 High/yuv420p at CRF 18 with AAC 48 kHz stereo. Missing tracks, corrupt
inputs, insufficient free space and missing runtime assets return clear errors.
