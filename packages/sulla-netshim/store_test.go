// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStateRepositoryPersistsControlPortAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	repo, err := newStateRepository(dir)
	if err != nil {
		t.Fatal(err)
	}
	firstListener, firstKeys, err := repo.initializeListener()
	if err != nil {
		t.Fatal(err)
	}
	firstPort := controlPort(firstListener)
	statePath := filepath.Join(dir, "netd.json")
	info, err := os.Stat(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("netd.json mode = %04o, want 0600", got)
	}
	if err := firstListener.Close(); err != nil {
		t.Fatal(err)
	}

	restartedRepo, err := newStateRepository(dir)
	if err != nil {
		t.Fatal(err)
	}
	secondListener, secondKeys, err := restartedRepo.initializeListener()
	if err != nil {
		t.Fatal(err)
	}
	defer secondListener.Close()
	if got := controlPort(secondListener); got != firstPort {
		t.Fatalf("restarted control port = %d, want persisted port %d", got, firstPort)
	}
	if firstKeys.MachinePublic != secondKeys.MachinePublic {
		t.Fatal("control machine key changed across restart")
	}

	_, _, err = restartedRepo.initializeListener()
	if err == nil || !strings.Contains(err.Error(), "refusing to rotate") {
		t.Fatalf("occupied persisted port error = %v, want explicit no-rotation failure", err)
	}
}

func TestBindDeviceIDResetsApprovalOnAccountSwitch(t *testing.T) {
	repo, err := newStateRepository(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if reset, err := repo.bindDeviceID("device-account-a"); err != nil || reset {
		t.Fatalf("initial device bind = reset %v, err %v; want no reset", reset, err)
	}
	if err := repo.setApprovalState(ApprovalApproved); err != nil {
		t.Fatal(err)
	}
	reset, err := repo.bindDeviceID("device-account-b")
	if err != nil {
		t.Fatal(err)
	}
	if !reset || repo.approvalState() != ApprovalWaiting {
		t.Fatalf("account switch reset = %v, approval = %q; want reset and waiting_for_cloud", reset, repo.approvalState())
	}
}

// Story: Jonathon receives map updates even when Cloud revision repeats or a new account starts at revision zero.
// Asked: 2027-01-01 · Source: epic brief, story 4.
// Catches: lost watch wakeups when revisions repeat or decrease during account replacement.
func TestMapStoreVersionSurvivesSameRevisionAndAccountSwitch(t *testing.T) {
 store := newMapStore(mapSnapshot{Revision:7, AccountLabel:"a"})
 _, version := store.snapshotWithVersion()
 for _, next := range []mapSnapshot{{Revision:7,AccountLabel:"a"},{Revision:0,AccountLabel:"b"}} {
  watch := store.watch()
  store.replace(next)
  select { case <-watch: default: t.Fatal("replacement did not notify existing watcher") }
  snapshot, got, err := store.wait(t.Context(),version)
  if err != nil || got <= version || snapshot.AccountLabel != next.AccountLabel || snapshot.Revision != next.Revision { t.Fatalf("replacement = %#v, version %d after %d, error %v",snapshot,got,version,err) }
  version = got
  select { case <-store.watch(): t.Fatal("new watcher already closed"); default: }
 }
}
