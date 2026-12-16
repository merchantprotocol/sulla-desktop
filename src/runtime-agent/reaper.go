// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	reapInterval = 100 * time.Millisecond
	// Scans a zombie must survive before it counts as abandoned (about 2s).
	// Scans are counted instead of wall time so a paused VM cannot expire it.
	reapScans = 20
)

// zombieKey names one process even if its PID is reused later.
type zombieKey struct {
	pid   int
	start string
}

// orphanReaper collects the orphans PID 1 adopts. The agent's own children
// (guest exec, modprobe, fstrim, the daemons) also have it as their parent, and
// reaping one of those before its cmd.Wait loses the exit status: Wait returns
// ECHILD and a command that succeeded is reported as 255 with no stderr. A
// child with a waiter is collected as soon as it exits, so only a zombie that
// stays unclaimed across many scans is an orphan.
type orphanReaper struct {
	parent int
	scans  int
	seen   map[zombieKey]int
}

func newOrphanReaper(parent, scans int) *orphanReaper {
	return &orphanReaper{parent: parent, scans: scans, seen: map[zombieKey]int{}}
}

func (r *orphanReaper) run() {
	for {
		r.scan()
		time.Sleep(reapInterval)
	}
}

func (r *orphanReaper) scan() {
	zombies := map[zombieKey]int{}
	entries, _ := filepath.Glob("/proc/[0-9]*/stat")
	for _, entry := range entries {
		b, err := os.ReadFile(entry)
		if err != nil {
			continue
		}
		state, parent, start, ok := parseProcStat(string(b))
		if !ok || state != "Z" || parent != r.parent {
			continue
		}
		pid, _ := strconv.Atoi(filepath.Base(filepath.Dir(entry)))
		key := zombieKey{pid, start}
		if count := r.seen[key] + 1; count < r.scans {
			zombies[key] = count
			continue
		}
		var status syscall.WaitStatus
		_, _ = syscall.Wait4(pid, &status, syscall.WNOHANG, nil)
	}
	r.seen = zombies
}

// parseProcStat reads the state, parent PID and start time of /proc/PID/stat.
// The command name is in parentheses and may itself contain spaces or
// parentheses, so the fields are counted from the last one.
func parseProcStat(stat string) (state string, parent int, start string, ok bool) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return "", 0, "", false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 20 {
		return "", 0, "", false
	}
	parent, err := strconv.Atoi(fields[1])
	if err != nil {
		return "", 0, "", false
	}
	return fields[0], parent, fields[19], true
}
