// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

package main

import (
	"os"
	"os/exec"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestParseProcStat(t *testing.T) {
	tail := " Z 1 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 4242 0 0"
	for _, name := range []string{"(docker)", "(tmux: server)", "(odd) name)"} {
		state, parent, start, ok := parseProcStat("7 " + name + tail)
		if !ok || state != "Z" || parent != 1 || start != "4242" {
			t.Fatalf("parseProcStat(%s) = %q %d %q %v", name, state, parent, start, ok)
		}
	}
	if _, _, _, ok := parseProcStat("7 (short) Z 1"); ok {
		t.Fatal("accepted a truncated stat line")
	}
}

// risk: a guest command that succeeded was reported as exit 255, no stderr
func TestReaperLeavesExitStatusToTheWaiter(t *testing.T) {
	reaper := newOrphanReaper(os.Getpid(), reapScans)
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			select {
			case <-stop:
				return
			default:
				reaper.scan()
				time.Sleep(5 * time.Millisecond)
			}
		}
	}()
	var workers sync.WaitGroup
	for range 8 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for range 250 {
				if err := exec.Command("true").Run(); err != nil {
					t.Errorf("exit status lost: %v", err)
				}
			}
		}()
	}
	workers.Wait()
	close(stop)
	<-stopped
}

func TestReaperCollectsAbandonedZombie(t *testing.T) {
	cmd := exec.Command("true")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	reaper := newOrphanReaper(os.Getpid(), 3)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		reaper.scan()
		// Signal 0 reaches a zombie and fails once it has been collected.
		if syscall.Kill(cmd.Process.Pid, 0) == syscall.ESRCH {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("abandoned zombie was never collected")
}
