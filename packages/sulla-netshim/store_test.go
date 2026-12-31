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
