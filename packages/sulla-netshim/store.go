// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"context"
	"encoding"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sync"
	"time"

	"tailscale.com/types/key"
)

type persistedState struct {
	ControlPort      int    `json:"ctrlPort"`
	MachinePrivate   string `json:"machinePrivate"`
	AccountID        string `json:"accountId,omitempty"`
	DeviceID         string `json:"deviceId,omitempty"`
	PinnedMachineKey string `json:"pinnedMachineKey,omitempty"`
	PinnedNodeKey    string `json:"pinnedNodeKey,omitempty"`
	ApprovalState    string `json:"approvalState,omitempty"`
}

type stateRepository struct {
	mu   sync.Mutex
	path string
	data persistedState
}

func newStateRepository(dir string) (*stateRepository, error) {
	if dir == "" {
		return nil, errors.New("state directory is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create state directory: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, fmt.Errorf("protect state directory: %w", err)
	}
	r := &stateRepository{path: filepath.Join(dir, "netd.json")}
	if err := r.load(); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *stateRepository) load() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	info, err := os.Lstat(r.path)
	if errors.Is(err, os.ErrNotExist) {
		private, marshalErr := marshalTextKey(key.NewMachine())
		if marshalErr != nil {
			return fmt.Errorf("encode control machine key: %w", marshalErr)
		}
		r.data.MachinePrivate = private
		return r.saveLocked()
	}
	if err != nil {
		return fmt.Errorf("inspect state file: %w", err)
	}
	if !info.Mode().IsRegular() {
		return errors.New("state file is not a regular file")
	}
	if err := os.Chmod(r.path, 0o600); err != nil {
		return fmt.Errorf("protect state file: %w", err)
	}
	b, err := os.ReadFile(r.path)
	if err != nil {
		return fmt.Errorf("read state file: %w", err)
	}
	if len(b) > 1<<20 {
		return errors.New("state file exceeds 1 MiB")
	}
	if err := json.Unmarshal(b, &r.data); err != nil {
		return fmt.Errorf("decode state file: %w", err)
	}
	var private key.MachinePrivate
	if err := private.UnmarshalText([]byte(r.data.MachinePrivate)); err != nil || private.IsZero() {
		return errors.New("state file has an invalid control machine key")
	}
	return nil
}

func (r *stateRepository) initializeListener() (net.Listener, tailcfgKeyState, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var private key.MachinePrivate
	if err := private.UnmarshalText([]byte(r.data.MachinePrivate)); err != nil || private.IsZero() {
		return nil, tailcfgKeyState{}, errors.New("state file has an invalid control machine key")
	}
	port := r.data.ControlPort
	if port < 0 || port > 65535 {
		return nil, tailcfgKeyState{}, fmt.Errorf("persisted control port %d is invalid", port)
	}
	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", fmt.Sprint(port)))
	if err != nil {
		if port == 0 {
			return nil, tailcfgKeyState{}, fmt.Errorf("bind initial control listener: %w", err)
		}
		return nil, tailcfgKeyState{}, fmt.Errorf("persisted control port %d is busy; refusing to rotate it (stop the conflicting listener or repair netd.json): %w", port, err)
	}
	actualPort := listener.Addr().(*net.TCPAddr).Port
	if port == 0 {
		r.data.ControlPort = actualPort
		if err := r.saveLocked(); err != nil {
			listener.Close()
			return nil, tailcfgKeyState{}, err
		}
	}
	return listener, tailcfgKeyState{MachinePrivate: private, MachinePublic: private.Public()}, nil
}

func (r *stateRepository) pinIdentity(machine key.MachinePublic, node key.NodePublic, oldNode key.NodePublic) error {
	if machine.IsZero() || node.IsZero() {
		return errors.New("local registration omitted a machine or node key")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.data.PinnedMachineKey != "" {
		var pinned key.MachinePublic
		if err := pinned.UnmarshalText([]byte(r.data.PinnedMachineKey)); err != nil || pinned != machine {
			return errors.New("local control caller machine key does not match the TOFU-pinned key")
		}
	} else {
		text, err := marshalTextKey(machine)
		if err != nil {
			return fmt.Errorf("encode pinned machine key: %w", err)
		}
		r.data.PinnedMachineKey = text
	}
	if r.data.PinnedNodeKey != "" {
		var pinned key.NodePublic
		if err := pinned.UnmarshalText([]byte(r.data.PinnedNodeKey)); err != nil {
			return errors.New("persisted pinned node key is invalid")
		}
		if pinned != node {
			if oldNode.IsZero() || oldNode != pinned {
				return errors.New("local control caller node key does not match the TOFU-pinned key")
			}
			text, err := marshalTextKey(node)
			if err != nil {
				return fmt.Errorf("encode pinned node key: %w", err)
			}
			r.data.PinnedNodeKey = text
		}
	} else {
		text, err := marshalTextKey(node)
		if err != nil {
			return fmt.Errorf("encode pinned node key: %w", err)
		}
		r.data.PinnedNodeKey = text
	}
	return r.saveLocked()
}

func (r *stateRepository) pinnedNodeKey() (key.NodePublic, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var k key.NodePublic
	if r.data.PinnedNodeKey == "" {
		return k, errors.New("local node has not registered")
	}
	if err := k.UnmarshalText([]byte(r.data.PinnedNodeKey)); err != nil {
		return key.NodePublic{}, fmt.Errorf("decode pinned node key: %w", err)
	}
	return k, nil
}

func (r *stateRepository) verifyMachine(machine key.MachinePublic) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.data.PinnedMachineKey == "" {
		return errors.New("local machine key has not been pinned")
	}
	var pinned key.MachinePublic
	if err := pinned.UnmarshalText([]byte(r.data.PinnedMachineKey)); err != nil {
		return errors.New("persisted pinned machine key is invalid")
	}
	if pinned != machine {
		return errors.New("local caller machine key does not match the TOFU-pinned key")
	}
	return nil
}

func marshalTextKey(value encoding.TextMarshaler) (string, error) {
	text, err := value.MarshalText()
	return string(text), err
}

func (r *stateRepository) setApprovalState(state string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.data.ApprovalState = state
	return r.saveLocked()
}

func (r *stateRepository) bindDeviceID(deviceID string) (bool, error) {
	return r.bindIdentity("", deviceID)
}

func (r *stateRepository) bindIdentity(accountID, deviceID string) (bool, error) {
	if deviceID == "" {
		return false, errors.New("Cloud device ID is required")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	oldAccountID := r.data.AccountID
	oldDeviceID := r.data.DeviceID
	oldApprovalState := r.data.ApprovalState
	accountChanged := (oldAccountID != "" && oldAccountID != accountID) || (oldAccountID == "" && accountID != "" && oldDeviceID == deviceID && oldApprovalState != "" && oldApprovalState != ApprovalWaiting)
	resetApproval := accountChanged || (oldDeviceID != "" && oldDeviceID != deviceID) || (oldDeviceID == "" && oldApprovalState != "" && oldApprovalState != ApprovalWaiting)
	if oldDeviceID == deviceID && oldAccountID == accountID && !resetApproval {
		return false, nil
	}
	r.data.DeviceID = deviceID
	r.data.AccountID = accountID
	if resetApproval {
		r.data.ApprovalState = ApprovalWaiting
	}
	if err := r.saveLocked(); err != nil {
		r.data.DeviceID = oldDeviceID
		r.data.AccountID = oldAccountID
		r.data.ApprovalState = oldApprovalState
		return false, err
	}
	return resetApproval, nil
}

func (r *stateRepository) approvalState() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.data.ApprovalState
}

func (r *stateRepository) saveLocked() error {
	b, err := json.MarshalIndent(r.data, "", "  ")
	if err != nil {
		return fmt.Errorf("encode state file: %w", err)
	}
	f, err := os.CreateTemp(filepath.Dir(r.path), ".netd-*.tmp")
	if err != nil {
		return fmt.Errorf("create state temp file: %w", err)
	}
	name := f.Name()
	defer os.Remove(name)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return fmt.Errorf("protect state file: %w", err)
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return fmt.Errorf("write state file: %w", err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return fmt.Errorf("sync state file: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close state file: %w", err)
	}
	if err := os.Rename(name, r.path); err != nil {
		return fmt.Errorf("replace state file: %w", err)
	}
	dir, err := os.Open(filepath.Dir(r.path))
	if err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

type mapStore struct {
	mu      sync.RWMutex
	current mapSnapshot
	version uint64
	changed chan struct{}
}

func newMapStore(initial mapSnapshot) *mapStore {
	return &mapStore{current: cloneMapSnapshot(initial), changed: make(chan struct{})}
}

func (s *mapStore) snapshot() mapSnapshot {
	snapshot, _ := s.snapshotWithVersion()
	return snapshot
}

func (s *mapStore) snapshotWithVersion() (mapSnapshot, uint64) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneMapSnapshot(s.current), s.version
}

func (s *mapStore) watch() <-chan struct{} {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.changed
}

func (s *mapStore) replace(next mapSnapshot) {
	s.mu.Lock()
	s.current = cloneMapSnapshot(next)
	s.version++
	close(s.changed)
	s.changed = make(chan struct{})
	s.mu.Unlock()
}

func (s *mapStore) update(fn func(*mapSnapshot) bool) (mapSnapshot, uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()

	next := cloneMapSnapshot(s.current)
	if !fn(&next) {
		return cloneMapSnapshot(s.current), s.version
	}
	s.current = cloneMapSnapshot(next)
	s.version++
	close(s.changed)
	s.changed = make(chan struct{})
	return cloneMapSnapshot(s.current), s.version
}

func (s *mapStore) wait(ctx context.Context, sinceVersion uint64) (mapSnapshot, uint64, error) {
	s.mu.RLock()
	current, version, changed := cloneMapSnapshot(s.current), s.version, s.changed
	if version > sinceVersion {
		s.mu.RUnlock()
		return current, version, nil
	}
	s.mu.RUnlock()
	select {
	case <-ctx.Done():
		return mapSnapshot{}, sinceVersion, ctx.Err()
	case <-changed:
		next, version := s.snapshotWithVersion()
		return next, version, nil
	}
}

func cloneMapSnapshot(s mapSnapshot) mapSnapshot {
	s.Peers = append([]cloudDevice(nil), s.Peers...)
	for i := range s.Peers {
		s.Peers[i].Endpoints = append([]netip.AddrPort(nil), s.Peers[i].Endpoints...)
	}
	s.Self.Endpoints = append([]netip.AddrPort(nil), s.Self.Endpoints...)
	return s
}

type netmapCache struct {
	path string
}

func newNetmapCache(stateDir string) *netmapCache {
	return &netmapCache{path: filepath.Join(stateDir, "netmap-cache.json")}
}

func (c *netmapCache) load(now time.Time) (mapSnapshot, bool) {
	b, err := os.ReadFile(c.path)
	if err != nil || len(b) > 4<<20 {
		return mapSnapshot{}, false
	}
	var f netmapCacheFile
	if json.Unmarshal(b, &f) != nil || f.SavedAt.IsZero() || now.Sub(f.SavedAt) > 7*24*time.Hour || f.SavedAt.After(now.Add(time.Minute)) {
		return mapSnapshot{}, false
	}
	self, ok := cacheDeviceToCloud(f.Self)
	if !ok || len(f.Peers) > 4096 {
		return mapSnapshot{}, false
	}
	peers := make([]cloudDevice, 0, len(f.Peers))
	for _, peer := range f.Peers {
		if converted, valid := cacheDeviceToCloud(peer); valid {
			peers = append(peers, converted)
		}
	}
	return mapSnapshot{Revision: f.Revision, Self: self, Peers: peers, ApprovalState: ApprovalApproved, UpdatedAt: f.SavedAt}, true
}

func (c *netmapCache) save(snapshot mapSnapshot, now time.Time) error {
	if snapshot.ApprovalState != ApprovalApproved || snapshot.Self.NodeID <= 0 {
		return nil
	}
	f := netmapCacheFile{SavedAt: now, Revision: snapshot.Revision, Self: toCacheDevice(snapshot.Self)}
	for _, peer := range snapshot.Peers {
		if peer.ApprovalState == ApprovalApproved && peer.NodeID > 0 {
			f.Peers = append(f.Peers, toCacheDevice(peer))
		}
	}
	b, err := json.Marshal(f)
	if err != nil {
		return err
	}
	fh, err := os.CreateTemp(filepath.Dir(c.path), ".netmap-*.tmp")
	if err != nil {
		return err
	}
	name := fh.Name()
	defer os.Remove(name)
	if err := fh.Chmod(0o600); err != nil {
		fh.Close()
		return err
	}
	if _, err := fh.Write(b); err != nil {
		fh.Close()
		return err
	}
	if err := fh.Sync(); err != nil {
		fh.Close()
		return err
	}
	if err := fh.Close(); err != nil {
		return err
	}
	return os.Rename(name, c.path)
}

func (c *netmapCache) clear() error {
	if err := os.Remove(c.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func toCacheDevice(d cloudDevice) cacheDevice {
	return cacheDevice{NodeID: d.NodeID, NodePubKey: d.NodePubKey, MachinePubKey: d.MachinePubKey, DiscoPubKey: d.DiscoPubKey, IP4: d.IP4, Endpoints: append([]netip.AddrPort(nil), d.Endpoints...)}
}

func cacheDeviceToCloud(d cacheDevice) (cloudDevice, bool) {
	if d.NodeID <= 0 || d.NodePubKey.IsZero() || d.MachinePubKey.IsZero() {
		return cloudDevice{}, false
	}
	if d.IP4 != "" {
		ip, err := netip.ParseAddr(d.IP4)
		if err != nil || !ip.Is4() {
			return cloudDevice{}, false
		}
	}
	return cloudDevice{NodeID: d.NodeID, NodePubKey: d.NodePubKey, MachinePubKey: d.MachinePubKey, DiscoPubKey: d.DiscoPubKey, IP4: d.IP4, Endpoints: append([]netip.AddrPort(nil), d.Endpoints...), ApprovalState: ApprovalApproved}, true
}
