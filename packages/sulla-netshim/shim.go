// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net"
	"strings"
	"sync"
	"time"
)

// Shim owns the local control server, TLS DERP bridge, Cloud clients, and
// persisted public network state for one Sulla device.
type Shim struct {
	controlURL string
	repo       *stateRepository
	store      *mapStore
	cloud      *cloudClient
	relay      *cloudRelay
	derp       *derpBridge
	control    *controlServer
	listener   net.Listener
	serveDone  <-chan error
	authMu     sync.Mutex
	stopOnce   sync.Once
	stopErr    error
}

// Start constructs the shim, restores its stable control port and key, and
// starts loopback control and DERP listeners. Cloud auth can be provided in
// Config or supplied later through UpdateAuth.
func Start(cfg Config) (*Shim, error) {
	if cfg.DeviceType == "" {
		cfg.DeviceType = "mac"
	}
	if cfg.DeviceType != "mac" && cfg.DeviceType != "phone" && cfg.DeviceType != "other" {
		return nil, errors.New("DeviceType must be mac, phone, or other")
	}
	logf := cfg.Logf
	if logf == nil {
		logf = log.Printf
		cfg.Logf = logf
	}
	repo, err := newStateRepository(cfg.StateDir)
	if err != nil {
		return nil, err
	}
	if cfg.DeviceID != "" {
		if _, err := repo.bindDeviceID(cfg.DeviceID); err != nil {
			return nil, err
		}
	}
	listener, keys, err := repo.initializeListener()
	if err != nil {
		return nil, err
	}
	cache := newNetmapCache(cfg.StateDir)
	initial := mapSnapshot{ApprovalState: repo.approvalState(), UpdatedAt: time.Now()}
	if initial.ApprovalState == ApprovalApproved {
		if cached, ok := cache.load(time.Now()); ok {
			initial = cached
			initial.CloudReachable = false
		}
	} else if initial.ApprovalState == "" {
		initial.ApprovalState = ApprovalWaiting
	}
	store := newMapStore(initial)
	derp, err := newDerpBridge(cfg.MeshKey, controlPort(listener), logf)
	if err != nil {
		listener.Close()
		return nil, err
	}
	cloud, err := newCloudClient(cfg, store, repo, cache, derp)
	if err != nil {
		derp.close()
		listener.Close()
		return nil, err
	}
	control := newControlServer(repo, cloud, store, derp, keys, cfg)
	shim := &Shim{controlURL: controlAddress(listener), repo: repo, store: store, cloud: cloud, derp: derp, control: control, listener: listener}
	relay := newCloudRelay(cloud, derp, logf)
	shim.relay = relay
	derp.setPacketSender(relay)
	derp.OnSnapshot(initial)
	shim.serveDone = control.serve(listener)
	if strings.TrimSpace(cfg.AccessToken) != "" {
		if err := shim.UpdateAuth(cfg.AccessToken, cfg.DeviceID, cfg.Proof); err != nil {
			_ = shim.Stop()
			return nil, err
		}
	}
	return shim, nil
}

// ControlURL returns the persisted local control-plane URL used as the
// built-in tailscaled's --login-server value.
func (s *Shim) ControlURL() string { return s.controlURL }

// UpdateAuth installs or refreshes the Cloud bearer token and proof signer.
func (s *Shim) UpdateAuth(token, deviceID string, proof DeviceSessionProof) error {
	token = strings.TrimSpace(token)
	deviceID = strings.TrimSpace(deviceID)
	if token == "" || deviceID == "" || proof == nil {
		return errors.New("Cloud auth requires an access token, device ID, and DeviceSessionProof callback")
	}
	s.authMu.Lock()
	defer s.authMu.Unlock()
	resetApproval, err := s.repo.bindIdentity(jwtSubject(token), deviceID)
	if err != nil {
		return err
	}
	s.control.onAuthUpdated()
	if resetApproval {
		s.cloud.stopStream()
		s.cloud.resetEndpoints()
		s.cloud.publishMu.Lock()
		network, _ := s.store.update(func(network *mapSnapshot) bool {
			previousSelf := network.Self
			network.Self = cloudDevice{NodePubKey: previousSelf.NodePubKey, MachinePubKey: previousSelf.MachinePubKey, DiscoPubKey: previousSelf.DiscoPubKey, DeviceName: previousSelf.DeviceName, DeviceType: previousSelf.DeviceType, ApprovalState: ApprovalWaiting}
			network.Peers = nil
			network.ApprovalState = ApprovalWaiting
			network.AccountLabel = ""
			network.DNSName = ""
			network.CertDomain = ""
			network.UserLogin = ""
			network.Revision = 0
			network.EventSeq++
			network.CloudReachable = false
			network.UpdatedAt = time.Now()
			return true
		})
		if err := s.repo.setApprovalState(ApprovalWaiting); err != nil && s.cloud.logf != nil {
			s.cloud.logf("sulla-netshim: persist account-switch approval reset: %v", err)
		}
		if err := s.cloud.cache.clear(); err != nil && s.cloud.logf != nil {
			s.cloud.logf("sulla-netshim: clear previous account netmap cache: %v", err)
		}
		s.derp.OnSnapshot(network)
		s.cloud.publishMu.Unlock()
	}
	if err := s.cloud.setAuth(token, deviceID, proof); err != nil {
		return err
	}
	s.control.onAuthReady()
	return s.relay.setAuth()
}

// ApproveDevice authorizes one pending device through Sulla Cloud.
func (s *Shim) ApproveDevice(ctx context.Context, deviceID string) error {
	return s.cloud.approveDevice(ctx, deviceID, "approve")
}

// DenyDevice rejects one pending device through Sulla Cloud.
func (s *Shim) DenyDevice(ctx context.Context, deviceID string) error {
	return s.cloud.approveDevice(ctx, deviceID, "deny")
}

// RevokeDevice immediately removes one approved device through Sulla Cloud.
func (s *Shim) RevokeDevice(ctx context.Context, deviceID string) error {
	return s.cloud.approveDevice(ctx, deviceID, "revoke")
}

// ListDevices returns the caller's account devices from Sulla Cloud.
func (s *Shim) ListDevices(ctx context.Context) ([]Device, error) {
	return s.cloud.listDevices(ctx)
}

// State returns an immutable, non-secret view of current shim status.
func (s *Shim) State() StateSnapshot {
	network := s.store.snapshot()
	deviceID := network.Self.DeviceID
	if deviceID == "" {
		if credentials, err := s.cloud.credentialsSnapshot(); err == nil {
			deviceID = credentials.deviceID
		}
	}
	approval := network.ApprovalState
	if approval == "" {
		approval = ApprovalWaiting
	}
	return StateSnapshot{ControlURL: s.controlURL, DERPURL: s.derp.url, DeviceID: deviceID, NodeID: network.Self.NodeID, NodeLabel: network.Self.NodeLabel, AccountLabel: network.AccountLabel, AssignedIP4: network.Self.IP4, ApprovalState: approval, CloudReachable: network.CloudReachable, Revision: network.Revision, EventSeq: network.EventSeq, PeerCount: len(network.Peers), UpdatedAt: network.UpdatedAt}
}

func jwtSubject(token string) string {
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[1] == "" {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	var claims struct {
		Sub string `json:"sub"`
	}
	if json.Unmarshal(payload, &claims) != nil {
		return ""
	}
	return strings.TrimSpace(claims.Sub)
}

// Stop closes relay, Cloud, control, and DERP listeners. It is safe to call
// repeatedly.
func (s *Shim) Stop() error {
	s.stopOnce.Do(func() {
		s.relay.close()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := s.control.shutdown(ctx, s.serveDone); err != nil {
			s.stopErr = err
		}
		s.cloud.close()
		if err := s.derp.close(); err != nil && s.stopErr == nil {
			s.stopErr = err
		}
	})
	return s.stopErr
}
