// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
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

// risk: sign-in — netd must be able to start before its scoped Cloud credential is available.
func TestStartWithEmptyAccessTokenAllowsDeferredUpdateAuth(t *testing.T) {
	shim, err := Start(Config{
		StateDir:    t.TempDir(),
		CloudURL:    "https://127.0.0.1:9",
		DeviceID:    "device-deferred-auth",
		AccessToken: "",
		Proof:       testDeviceProof,
	})
	if err != nil {
		t.Fatalf("Start with an empty access token: %v", err)
	}
	t.Cleanup(func() {
		if err := shim.Stop(); err != nil {
			t.Errorf("stop shim: %v", err)
		}
	})
	if _, err := shim.cloud.credentialsSnapshot(); err == nil {
		t.Fatal("Cloud credentials unexpectedly configured before deferred UpdateAuth")
	}

	if err := shim.UpdateAuth("synthetic-runtime-token", "device-deferred-auth", testDeviceProof); err != nil {
		t.Fatalf("deferred UpdateAuth: %v", err)
	}
	credentials, err := shim.cloud.credentialsSnapshot()
	if err != nil {
		t.Fatalf("read installed Cloud credentials: %v", err)
	}
	if credentials.token != "synthetic-runtime-token" || credentials.deviceID != "device-deferred-auth" || credentials.proof == nil {
		t.Fatalf("installed Cloud credentials = %#v, want the deferred device token and proof", credentials)
	}
}
