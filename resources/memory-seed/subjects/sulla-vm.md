---
slug: sulla-vm
kind: system
name: Sulla VM
parent: sulla
aliases: [VM, Sulla runtime, exec, exechost, guest]
---

## Overview
The Sulla VM is the isolated Linux guest, run by Sulla's own macOS runtime. Worker agents do routine shell work in their own containers; VM `exec` remains available when a task needs the runtime guest. Managed human files appear at `/mnt/sulla-files`; the host home and external volumes are not mounted. Mac `exechost` remains available under the existing Administrative Access setting when a task needs the host.

## Facts
- VM-specific services and paths are available through VM tools when the task needs them; do not use shared VM paths for routine worker checkouts or scratch.
- App resources are mounted read-only into the VM; selected host content is reached through Files, not raw host paths.
- Core VM ports are PostgreSQL 30116, Redis 30117, Python 30118, Shell 30119, and Node.js 30120.
- The host gateway is `192.168.5.2`; prefer reaching a host-side network service from the VM over running host shell commands.

## Rules
- DO: Keep routine work in your own container's working directory or `/tmp` inside that container.
- DO: Push code worth keeping to GitHub and save durable plans, reports, decisions, and notes to Sulla Files.
- DON'T: Assume the host home is mounted or that a host path is valid in the VM.
- DON'T: Use AppleScript to open Terminal for shell commands. Use VM `exec` or Mac `exechost` when the task needs that location.
