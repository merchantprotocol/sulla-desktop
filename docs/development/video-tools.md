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
sulla video/captions '{"input":"transcript.json","video":"clip.mp4","burnIn":true}'
sulla video/overlay '{"input":"clip.mp4","items":[{"type":"text","text":"Hello","start":0,"end":4,"position":"center"}]}'
sulla video/export '{"input":"clip.mp4","preset":"youtube_1080p"}'
```

`clean_audio` uses two-pass loudnorm and remeasures its output; it fails when
integrated loudness is more than 1 LU from the requested target. `sync_audio`
uses the mic/video `startOffset` difference from the capture manifest when the
caller omits `offsetMs`. `cut` writes an adjacent `.edl.json`, and `concat` can
consume that EDL through `segmentList`.

`export` verifies the requested resolution, H.264/AAC codecs, MP4 faststart
layout, and output loudness. For `youtube_1080p`, the target is 1920×1080,
H.264 High/yuv420p at CRF 18 with AAC 48 kHz stereo. Missing tracks, corrupt
inputs, insufficient free space and missing runtime assets return clear errors.
