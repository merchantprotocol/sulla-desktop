// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"encoding/base64"
 "context"
 "fmt"
 "sync"
 "sync/atomic"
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

// Story: Jonathon's token refresh cannot be overwritten by a registration response from older auth.
// Asked: 2027-01-01 · Source: epic brief, story 4.
// Catches: publishing stale approval/map identity after UpdateAuth advances the auth generation.
func TestUpdateAuthRejectsInFlightStaleRegistration(t *testing.T) {
 entered := make(chan struct{})
 release := make(chan struct{})
 var releaseOnce sync.Once
 unblock := func(){ releaseOnce.Do(func(){ close(release) }) }
 defer unblock()
 client := testCloudClient(t,func(request *http.Request)(*http.Response,error){
  close(entered)
  // Model an outside service completing despite cancellation; the generation guard must still reject it.
  <-release
  return jsonCloudResponse(request,`{"deviceId":"self","nodeId":99,"nodeLabel":"stale","acctLabel":"old","revision":99,"approvalState":"approved","assignedIp4":"100.64.0.99"}`),nil
 })
 if _,err := client.repo.bindIdentity("account","self"); err != nil { t.Fatal(err) }
 request := localMapRequest{Machine:key.NewMachine().Public(),NodeKey:key.NewNode().Public(),DiscoKey:key.NewDisco().Public()}
 control := newControlServer(client.repo,client,client.store,nil,tailcfgKeyState{},Config{})
 control.authReady = true; control.authGeneration = 1; control.latestMapRequest = &request
 relay := newCloudRelay(client,nil,nil)
 t.Cleanup(relay.close)
 shim := &Shim{repo:client.repo,store:client.store,cloud:client,control:control,relay:relay}
 result := make(chan error,1)
 go func(){ result <- control.registerWithCloud(t.Context(),1,"self",request) }()
 select { case <-entered: case <-time.After(time.Second): t.Fatal("registration did not start") }
 noNetworkProof := func(string,string,[]byte)(http.Header,error){ return nil,errors.New("synthetic offline signer") }
 if err := shim.UpdateAuth(fakeNetJWT("account"),"self",noNetworkProof); err != nil { t.Fatal(err) }
 unblock()
 select { case err := <-result: if err != nil { t.Fatal(err) }; case <-time.After(time.Second): t.Fatal("old registration did not finish") }
 snapshot := client.store.snapshot()
 if snapshot.Revision != 0 || snapshot.Self.NodeID == 99 || snapshot.AccountLabel == "old" || snapshot.ApprovalState == ApprovalApproved { t.Fatalf("stale auth overwrote current map: %#v",snapshot) }
 if control.registeredAuthGen != 0 { t.Fatal("stale registration marked current auth registered") }
}

// Story: Jonathon's pending device registration retries without blocking callers or spawning duplicate registrations.
// Asked: 2027-01-01 · Source: epic brief, story 4.
// Catches: blocking coalesced signals, lost retry wakeup or a retry that never publishes the registration.
func TestRegistrationRetrySignalsCoalesce(t *testing.T) {
 entered := make(chan struct{})
 release := make(chan struct{})
 var releaseOnce sync.Once
 unblock := func(){ releaseOnce.Do(func(){ close(release) }) }
 defer unblock()
 var attempts atomic.Int32
 client := testCloudClient(t,func(request *http.Request)(*http.Response,error){
  if attempts.Add(1) == 1 { close(entered); <-release; return nil,errors.New("synthetic transient failure") }
  return jsonCloudResponse(request,`{"deviceId":"self","nodeId":1,"nodeLabel":"desktop","acctLabel":"synthetic","revision":1,"approvalState":"approved","assignedIp4":"100.64.0.1"}`),nil
 })
 request := localMapRequest{Machine:key.NewMachine().Public(),NodeKey:key.NewNode().Public(),DiscoKey:key.NewDisco().Public()}
 control := newControlServer(client.repo,client,client.store,nil,tailcfgKeyState{},Config{})
 control.authReady = true; control.authGeneration = 1; control.latestMapRequest = &request
 ctx,cancel := context.WithTimeout(t.Context(),2*time.Second)
 done := make(chan struct{})
 go func(){ defer close(done); control.registrationLoop(ctx) }()
 defer func(){ unblock(); cancel(); <-done }()
 select { case <-entered: case <-ctx.Done(): t.Fatal("first registration did not start") }
 signaled := make(chan struct{})
 go func(){ for range 100 { control.signalRegistration() }; close(signaled) }()
 select { case <-signaled: case <-ctx.Done(): t.Fatal("coalesced retry signal blocked") }
 unblock()
 _,version := client.store.snapshotWithVersion()
 if client.store.snapshot().Self.NodeID != 1 {
  if _,_,err := client.store.wait(ctx,version); err != nil { t.Fatal(err) }
 }
 if client.store.snapshot().Self.NodeID != 1 || attempts.Load() != 2 { t.Fatalf("retry did not publish exactly once: snapshot %#v, attempts %d",client.store.snapshot(),attempts.Load()) }
}

// Story: Jonathon can refresh auth concurrently without races or mismatched device credentials/state.
// Asked: 2027-01-01 · Source: epic brief, story 4.
// Catches: unsynchronized UpdateAuth calls, lifecycle deadlocks or credentials/state disagreement under -race.
func TestConcurrentUpdateAuthSerializesIdentity(t *testing.T) {
 shim,err := Start(Config{StateDir:t.TempDir(),CloudURL:"https://cloud.sulla.test"}); if err != nil { t.Fatal(err) }
 defer shim.Stop()
 noNetworkProof := func(string,string,[]byte)(http.Header,error){ return nil,errors.New("synthetic offline signer") }
 start := make(chan struct{})
 results := make(chan error,8)
 var workers sync.WaitGroup
 for i:=0;i<8;i++ { workers.Add(1); go func(i int){ defer workers.Done(); <-start; results <- shim.UpdateAuth(fakeNetJWT(fmt.Sprintf("account-%d",i)),fmt.Sprintf("device-%d",i),noNetworkProof) }(i) }
 close(start)
 workers.Wait(); close(results)
 for err := range results { if err != nil { t.Fatal(err) } }
 credentials,err := shim.cloud.credentialsSnapshot(); if err != nil { t.Fatal(err) }
 if shim.State().DeviceID != credentials.deviceID { t.Fatalf("state device %q != auth device %q",shim.State().DeviceID,credentials.deviceID) }
 shim.control.registrationMu.Lock(); generation,ready := shim.control.authGeneration,shim.control.authReady; shim.control.registrationMu.Unlock()
 if generation != 8 || !ready { t.Fatalf("concurrent auth left generation %d ready=%v",generation,ready) }
}
