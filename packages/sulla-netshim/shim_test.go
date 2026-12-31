// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"tailscale.com/types/key"
)

func testDeviceProof(string, string, []byte) (http.Header, error) {
	return make(http.Header), nil
}

func TestUpdateAuthAccountSwitchClearsOldNetmapAndCache(t *testing.T) {
	shim, err := Start(Config{StateDir: t.TempDir(), CloudURL: "https://127.0.0.1:9"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := shim.Stop(); err != nil {
			t.Errorf("stop shim: %v", err)
		}
	})
	if err := shim.UpdateAuth("synthetic-token-a", "device-account-a", testDeviceProof); err != nil {
		t.Fatal(err)
	}

	snapshot := mapSnapshot{
		Revision: 7,
		Self: cloudDevice{
			DeviceID: "device-account-a", NodeID: 11, NodePubKey: key.NewNode().Public(),
			MachinePubKey: key.NewMachine().Public(), IP4: "100.64.0.11", ApprovalState: ApprovalApproved,
		},
		Peers:          []cloudDevice{{DeviceID: "peer-a", NodeID: 12, NodePubKey: key.NewNode().Public(), MachinePubKey: key.NewMachine().Public(), IP4: "100.64.0.12", ApprovalState: ApprovalApproved}},
		ApprovalState:  ApprovalApproved,
		AccountLabel:   "account-a",
		CloudReachable: true,
		UpdatedAt:      time.Now(),
	}
	shim.store.replace(snapshot)
	if err := shim.repo.setApprovalState(ApprovalApproved); err != nil {
		t.Fatal(err)
	}
	if err := shim.cloud.cache.save(snapshot, time.Now()); err != nil {
		t.Fatal(err)
	}
	cachePath := shim.cloud.cache.path
	if _, err := os.Stat(cachePath); err != nil {
		t.Fatalf("approved netmap cache was not created: %v", err)
	}

	if err := shim.UpdateAuth("synthetic-token-b", "device-account-b", testDeviceProof); err != nil {
		t.Fatal(err)
	}
	state := shim.State()
	if state.DeviceID != "device-account-b" || state.ApprovalState != ApprovalWaiting || state.PeerCount != 0 || state.AccountLabel != "" {
		t.Fatalf("post-switch state = %#v, want new device waiting with no old peers/account label", state)
	}
	if _, err := os.Stat(cachePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old account cache remains after auth switch: stat error %v", err)
	}
}

type hostRecordingTransport struct{ hosts []string }

func (t *hostRecordingTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	t.hosts = append(t.hosts, request.URL.Hostname())
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(`{"devices":[]}`)),
		Request:    request,
	}, nil
}

func TestCloudSignInRequestHasZeroTailscaleHostTraffic(t *testing.T) {
	transport := &hostRecordingTransport{}
	repo, err := newStateRepository(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store := newMapStore(mapSnapshot{ApprovalState: ApprovalWaiting})
	client, err := newCloudClient(Config{
		CloudURL:   "https://cloud.sulla.test",
		HTTPClient: &http.Client{Transport: transport},
	}, store, repo, newNetmapCache(t.TempDir()), nil)
	if err != nil {
		t.Fatal(err)
	}
	client.credentials = cloudCredentials{token: "synthetic-runtime-token", deviceID: "device-test", proof: testDeviceProof}
	if _, err := client.listDevices(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, host := range transport.hosts {
		if strings.HasSuffix(host, ".tailscale.com") || strings.HasSuffix(host, ".tailscale.io") || host == "tailscale.com" || host == "tailscale.io" {
			t.Errorf("network request reached forbidden external Tailscale host %q", host)
		}
	}
	if len(transport.hosts) != 1 || transport.hosts[0] != "cloud.sulla.test" {
		t.Fatalf("mocked request hosts = %v, want only cloud.sulla.test", transport.hosts)
	}
}

func TestStartAllowsEmptyInitialAccessToken(t *testing.T) {
	// Startup before desktop pushes a token must still leave the control shim running cleanly.
	shim, err := Start(Config{StateDir: t.TempDir(), CloudURL: "https://127.0.0.1:9"})
	if err != nil {
		t.Fatalf("Start with empty initial AccessToken failed: %v", err)
	}
	if err := shim.Stop(); err != nil {
		t.Fatalf("Stop after empty-token Start failed: %v", err)
	}
}

func fakeNetJWT(accountID string) string {
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256","typ":"NET_V1"}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"` + accountID + `"}`))
	return header + "." + payload + ".sig"
}

func TestUpdateAuthSameDeviceSwitchAccountClearsApprovalCacheAndRevision(t *testing.T) {
	shim, err := Start(Config{StateDir: t.TempDir(), CloudURL: "https://127.0.0.1:9"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = shim.Stop() })

	if err := shim.UpdateAuth(fakeNetJWT("acct-alpha"), "shared-mac-device", testDeviceProof); err != nil {
		t.Fatal(err)
	}
	snapshot := mapSnapshot{
		Revision: 9,
		Self: cloudDevice{
			DeviceID: "shared-mac-device", NodeID: 21, NodePubKey: key.NewNode().Public(),
			MachinePubKey: key.NewMachine().Public(), IP4: "100.64.0.21", ApprovalState: ApprovalApproved,
		},
		Peers:          []cloudDevice{{DeviceID: "peer-alpha", NodeID: 22, NodePubKey: key.NewNode().Public(), MachinePubKey: key.NewMachine().Public(), IP4: "100.64.0.22", ApprovalState: ApprovalApproved}},
		ApprovalState:  ApprovalApproved,
		AccountLabel:   "alpha",
		CloudReachable: true,
		UpdatedAt:      time.Now(),
	}
	shim.store.replace(snapshot)
	if err := shim.repo.setApprovalState(ApprovalApproved); err != nil {
		t.Fatal(err)
	}
	if err := shim.cloud.cache.save(snapshot, time.Now()); err != nil {
		t.Fatal(err)
	}

	// Same per-install deviceId, new Cloud account subject: must wipe A's cache, approval, and revision.
	if err := shim.UpdateAuth(fakeNetJWT("acct-beta"), "shared-mac-device", testDeviceProof); err != nil {
		t.Fatal(err)
	}
	state := shim.State()
	if state.ApprovalState != ApprovalWaiting || state.Revision != 0 || state.PeerCount != 0 || state.AccountLabel != "" {
		t.Fatalf("post-account-switch state = %#v, want waiting/rev0/no peers", state)
	}
	if _, err := os.Stat(shim.cloud.cache.path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old account netmap cache survived account switch: %v", err)
	}
}

func TestStreamApprovalEventsAdvanceEventSeq(t *testing.T) {
	shim, err := Start(Config{StateDir: t.TempDir(), CloudURL: "https://127.0.0.1:9"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = shim.Stop() })

	before := shim.State().EventSeq
	if err := shim.cloud.applyStreamMessage(cloudStreamMessage{Type: "approval-request", Revision: 0}); err != nil {
		t.Fatalf("approval-request stream error: %v", err)
	}
	if err := shim.cloud.applyStreamMessage(cloudStreamMessage{Type: "approval-resolved", Revision: 0}); err != nil {
		t.Fatalf("approval-resolved stream error: %v", err)
	}
	if after := shim.State().EventSeq; after < before+2 {
		t.Fatalf("EventSeq = %d, want >= %d", after, before+2)
	}
}
