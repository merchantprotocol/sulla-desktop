// SPDX-License-Identifier: GPL-2.0-or-later
//
// The ts2021 upgrade sequence below follows the public Tailscale controlhttp
// protocol. Adapted from tailscale.com/control/controlhttp/controlhttpserver.
// Copyright (c) Tailscale Inc & contributors; BSD-3-Clause.

package netshim

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/http2"
	"tailscale.com/control/controlhttp/controlhttpcommon"
	"tailscale.com/control/controlhttp/controlhttpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/types/key"
	"tailscale.com/util/zstdframe"
)

const (
	controlUpgradePath = "/ts2021"
	maxControlBody     = 4 << 20
)

type machineIdentityContextKey struct{}

type controlServer struct {
	repo               *stateRepository
	cloud              *cloudClient
	store              *mapStore
	derp               *derpBridge
	keys               tailcfgKeyState
	deviceName         string
	deviceType         string
	server             *http.Server
	listener           net.Listener
	logf               func(string, ...any)
	registrationMu     sync.Mutex
	authGeneration     uint64
	authReady          bool
	latestMapRequest   *localMapRequest
	registeredAuthGen  uint64
	registeredDeviceID string
	registeredNodeKey  key.NodePublic
	registeredDiscoKey key.DiscoPublic
	registrationCancel context.CancelFunc
	registrationWake   chan struct{}
	registrationStop   context.CancelFunc
	registrationDone   chan struct{}
	connMu             sync.Mutex
	connections        map[net.Conn]struct{}
	closing            bool
}

func newControlServer(repo *stateRepository, cloud *cloudClient, store *mapStore, derp *derpBridge, keys tailcfgKeyState, cfg Config) *controlServer {
	deviceType := cfg.DeviceType
	if deviceType == "" {
		deviceType = "mac"
	}
	return &controlServer{repo: repo, cloud: cloud, store: store, derp: derp, keys: keys, deviceName: cfg.DeviceName, deviceType: deviceType, logf: cfg.Logf, connections: make(map[net.Conn]struct{}), registrationWake: make(chan struct{}, 1)}
}

func (s *controlServer) serve(listener net.Listener) <-chan error {
	s.listener = listener
	registrationCtx, stopRegistration := context.WithCancel(context.Background())
	registrationDone := make(chan struct{})
	s.registrationMu.Lock()
	s.registrationStop = stopRegistration
	s.registrationDone = registrationDone
	s.registrationMu.Unlock()
	go func() {
		defer close(registrationDone)
		s.registrationLoop(registrationCtx)
	}()
	mux := http.NewServeMux()
	mux.HandleFunc("/key", s.handleKey)
	mux.HandleFunc(controlUpgradePath, s.handleUpgrade)
	mux.HandleFunc("/internal/derp-admit", s.handleDERPAdmission)
	s.server = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	done := make(chan error, 1)
	go func() {
		err := s.server.Serve(listener)
		if errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
			err = nil
		}
		done <- err
	}()
	return done
}

func (s *controlServer) handleKey(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	response := tailcfg.OverTLSPublicKeyResponse{PublicKey: s.keys.MachinePublic, LegacyPublicKey: s.keys.MachinePublic}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(response)
}

func (s *controlServer) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost && r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), controlhttpcommon.UpgradeHeaderValue) {
		http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		return
	}
	handshakeCtx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	noiseConn, err := controlhttpserver.AcceptHTTP(handshakeCtx, w, r, s.keys.MachinePrivate, nil)
	if err != nil {
		if s.logf != nil {
			s.logf("sulla-netshim: ts2021 Noise handshake failed: %v", err)
		}
		return
	}
	defer noiseConn.Close()
	if !s.trackConnection(noiseConn) {
		return
	}
	defer s.untrackConnection(noiseConn)
	baseCtx := context.WithValue(context.Background(), machineIdentityContextKey{}, noiseConn.Peer())
	(&http2.Server{}).ServeConn(noiseConn, &http2.ServeConnOpts{Context: baseCtx, Handler: s})
}

func (s *controlServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.ProtoMajor != 2 {
		http.Error(w, "control requests require HTTP/2 over ts2021", http.StatusHTTPVersionNotSupported)
		return
	}
	switch r.URL.Path {
	case "/machine/register":
		s.handleRegister(w, r)
	case "/machine/map":
		s.handleMap(w, r)
	case "/machine/set-dns":
		s.handleSetDNS(w, r)
	case "/machine/update-health":
		s.handleHealth(w, r)
	default:
		http.NotFound(w, r)
	}
}

func (s *controlServer) handleRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request tailcfg.RegisterRequest
	if err := decodeControlBody(r, &request); err != nil {
		http.Error(w, "invalid registration request", http.StatusBadRequest)
		return
	}
	machine, ok := s.machineFromRequest(r)
	if !ok || s.repo.pinIdentity(machine, request.NodeKey, request.OldNodeKey) != nil {
		http.Error(w, "local control caller identity rejected", http.StatusForbidden)
		return
	}
	deviceName := s.deviceName
	if deviceName == "" {
		deviceName = "Sulla device"
	}
	if request.Hostinfo != nil && request.Hostinfo.Hostname != "" {
		deviceName = request.Hostinfo.Hostname
	}
	current, _ := s.store.update(func(current *mapSnapshot) bool {
		changed := current.Self.NodePubKey != request.NodeKey || current.Self.MachinePubKey != machine || current.Self.DeviceName != deviceName || current.Self.DeviceType != s.deviceType
		current.Self.NodePubKey = request.NodeKey
		current.Self.MachinePubKey = machine
		current.Self.DeviceName = deviceName
		current.Self.DeviceType = s.deviceType
		if current.ApprovalState == "" {
			current.ApprovalState = ApprovalWaiting
			changed = true
		}
		if current.Self.ApprovalState != current.ApprovalState {
			current.Self.ApprovalState = current.ApprovalState
			changed = true
		}
		return changed
	})
	response := tailcfg.RegisterResponse{User: tailcfg.User{ID: tailcfg.UserID(1)}, MachineAuthorized: current.ApprovalState == ApprovalApproved}
	if current.UserLogin != "" {
		response.Login = tailcfg.Login{LoginName: current.UserLogin}
	}
	writeJSON(w, response)
}

func (s *controlServer) handleMap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request tailcfg.MapRequest
	if err := decodeControlBody(r, &request); err != nil {
		http.Error(w, "invalid map request", http.StatusBadRequest)
		return
	}
	if !s.authenticatedLocalNode(r, request.NodeKey) {
		http.Error(w, "local control caller identity rejected", http.StatusForbidden)
		return
	}
	var endpointGeneration uint64
	if s.cloud != nil && !request.ReadOnly && !request.DiscoKey.IsZero() {
		endpointGeneration = s.cloud.queueEndpoints(request.Endpoints)
	}
	if machine, ok := s.machineFromRequest(r); ok {
		s.store.update(func(current *mapSnapshot) bool {
			changed := current.Self.NodePubKey != request.NodeKey || current.Self.MachinePubKey != machine
			current.Self.NodePubKey = request.NodeKey
			current.Self.MachinePubKey = machine
			if !request.DiscoKey.IsZero() {
				if current.Self.DiscoPubKey != request.DiscoKey {
					current.Self.DiscoPubKey = request.DiscoKey
					changed = true
				}
			}
			return changed
		})
		if !request.ReadOnly && !request.DiscoKey.IsZero() {
			localRequest := localMapRequest{Machine: machine, NodeKey: request.NodeKey, DiscoKey: request.DiscoKey, Endpoints: append([]netip.AddrPort(nil), request.Endpoints...), EndpointGeneration: endpointGeneration}
			s.registrationMu.Lock()
			s.latestMapRequest = &localRequest
			s.registrationMu.Unlock()
			s.signalRegistration()
		}
	}
	current, lastVersion := s.store.snapshotWithVersion()
	response := s.buildMapResponse(current)
	w.Header().Set("Content-Type", "application/json")
	frameWriter := newMapFrameWriter(w, request.Compress)
	if !request.Stream {
		_ = frameWriter.write(response)
		return
	}
	if err := frameWriter.write(response); err != nil {
		return
	}
	previous := current
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		watch := s.store.watch()
		next, version := s.store.snapshotWithVersion()
		if version != lastVersion {
			if !s.sameMapState(previous, next) {
				if err := frameWriter.write(s.mapDelta(previous, next)); err != nil {
					return
				}
			}
			previous = next
			lastVersion = version
			continue
		}
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if err := frameWriter.write(&tailcfg.MapResponse{KeepAlive: true}); err != nil {
				return
			}
		case <-watch:
		}
	}
}

type mapFrameWriter struct {
	writer   http.ResponseWriter
	flusher  http.Flusher
	compress string
}

func newMapFrameWriter(writer http.ResponseWriter, compress string) *mapFrameWriter {
	flusher, _ := writer.(http.Flusher)
	return &mapFrameWriter{writer: writer, flusher: flusher, compress: compress}
}

func (w *mapFrameWriter) write(response *tailcfg.MapResponse) error {
	payload, err := json.Marshal(response)
	if err != nil {
		return err
	}
	if response.PacketFilter != nil && len(response.PacketFilter) == 0 {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(payload, &fields); err != nil {
			return err
		}
		fields["PacketFilter"] = json.RawMessage("[]")
		payload, err = json.Marshal(fields)
		if err != nil {
			return err
		}
	}
	if w.compress == "zstd" {
		payload = zstdframe.AppendEncode(nil, payload)
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(payload)))
	n, err := w.writer.Write(header[:])
	if err != nil {
		return err
	}
	if n != len(header) {
		return io.ErrShortWrite
	}
	n, err = w.writer.Write(payload)
	if err != nil {
		return err
	}
	if n != len(payload) {
		return io.ErrShortWrite
	}
	if w.flusher != nil {
		w.flusher.Flush()
	}
	return nil
}

func (s *controlServer) sameMapState(previous, next mapSnapshot) bool {
	return previous.ApprovalState == next.ApprovalState &&
		previous.AccountLabel == next.AccountLabel &&
		previous.CertDomain == next.CertDomain &&
		previous.UserLogin == next.UserLogin &&
		reflect.DeepEqual(previous.Self, next.Self) &&
		reflect.DeepEqual(previous.Peers, next.Peers)
}

func (s *controlServer) onAuthUpdated() {
	s.registrationMu.Lock()
	s.authGeneration++
	s.authReady = false
	if s.registrationCancel != nil {
		s.registrationCancel()
		s.registrationCancel = nil
	}
	s.registeredAuthGen = 0
	s.registeredDeviceID = ""
	s.registeredNodeKey = key.NodePublic{}
	s.registeredDiscoKey = key.DiscoPublic{}
	s.registrationMu.Unlock()
	s.signalRegistration()
}

func (s *controlServer) onAuthReady() {
	s.registrationMu.Lock()
	s.authReady = true
	s.registrationMu.Unlock()
	s.signalRegistration()
}

func (s *controlServer) signalRegistration() {
	select {
	case s.registrationWake <- struct{}{}:
	default:
	}
}

func (s *controlServer) registrationTarget() (uint64, localMapRequest, bool) {
	s.registrationMu.Lock()
	defer s.registrationMu.Unlock()
	if !s.authReady || s.latestMapRequest == nil || s.latestMapRequest.DiscoKey.IsZero() || s.cloud == nil {
		return 0, localMapRequest{}, false
	}
	request := *s.latestMapRequest
	request.Endpoints = append([]netip.AddrPort(nil), request.Endpoints...)
	return s.authGeneration, request, true
}

func (s *controlServer) registrationNeeded(generation uint64, deviceID string, request localMapRequest) bool {
	s.registrationMu.Lock()
	defer s.registrationMu.Unlock()
	if generation != s.authGeneration || !s.authReady || s.latestMapRequest == nil {
		return false
	}
	return s.registeredAuthGen != generation || s.registeredDeviceID != deviceID || s.registeredNodeKey != request.NodeKey || s.registeredDiscoKey != request.DiscoKey
}

func (s *controlServer) registrationLoop(ctx context.Context) {
	backoff := 2 * time.Second
	for ctx.Err() == nil {
		generation, request, ok := s.registrationTarget()
		if !ok {
			if !s.waitForRegistration(ctx, 0) {
				return
			}
			backoff = 2 * time.Second
			continue
		}
		credentials, err := s.cloud.credentialsSnapshot()
		if err == nil && !s.registrationNeeded(generation, credentials.deviceID, request) {
			if !s.waitForRegistration(ctx, 0) {
				return
			}
			backoff = 2 * time.Second
			continue
		}
		if err == nil {
			err = s.registerWithCloud(ctx, generation, credentials.deviceID, request)
		}
		if err == nil {
			backoff = 2 * time.Second
			continue
		}
		if s.logf != nil && ctx.Err() == nil {
			s.logf("sulla-netshim: Cloud registration pending: %v", err)
		}
		woken := s.waitForRegistration(ctx, backoff)
		if ctx.Err() != nil {
			return
		}
		if woken {
			backoff = 2 * time.Second
		} else if backoff < 30*time.Second {
			backoff *= 2
			if backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
		}
	}
}

func (s *controlServer) waitForRegistration(ctx context.Context, delay time.Duration) bool {
	if delay <= 0 {
		select {
		case <-ctx.Done():
			return false
		case <-s.registrationWake:
			return true
		}
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-s.registrationWake:
		return true
	case <-timer.C:
		return false
	}
}

func (s *controlServer) registerWithCloud(ctx context.Context, generation uint64, deviceID string, request localMapRequest) error {
	attemptCtx, cancel := context.WithCancel(ctx)
	s.registrationMu.Lock()
	if generation != s.authGeneration || !s.authReady || s.latestMapRequest == nil || s.latestMapRequest.Machine != request.Machine || s.latestMapRequest.NodeKey != request.NodeKey || s.latestMapRequest.DiscoKey != request.DiscoKey {
		s.registrationMu.Unlock()
		cancel()
		return nil
	}
	s.registrationCancel = cancel
	s.registrationMu.Unlock()
	defer func() {
		cancel()
		s.registrationMu.Lock()
		s.registrationCancel = nil
		s.registrationMu.Unlock()
	}()

	snapshot := s.store.snapshot()
	deviceName := snapshot.Self.DeviceName
	if deviceName == "" {
		deviceName = s.deviceName
	}
	deviceName = s.sanitizeDeviceName(deviceName)
	endpoints := canonicalEndpoints(request.Endpoints)
	regRequest := deviceRegisterRequest{DeviceName: deviceName, DeviceType: s.deviceType, NodePubKey: request.NodeKey, DiscoPubKey: request.DiscoKey, MachinePubKey: request.Machine, Endpoints: endpoints}
	registration, err := s.cloud.register(attemptCtx, regRequest)
	if err != nil {
		return err
	}
	if registration.DeviceID != deviceID {
		return errors.New("Cloud registration returned a different device identity")
	}

	s.registrationMu.Lock()
	if generation != s.authGeneration || !s.authReady || s.latestMapRequest == nil || s.latestMapRequest.Machine != request.Machine || s.latestMapRequest.NodeKey != request.NodeKey || s.latestMapRequest.DiscoKey != request.DiscoKey {
		s.registrationMu.Unlock()
		return nil
	}
	if err := s.cloud.applyRegistration(registration, regRequest); err != nil {
		s.registrationMu.Unlock()
		return err
	}
	s.cloud.noteRegisteredEndpoints(regRequest.Endpoints, request.EndpointGeneration)
	s.registeredAuthGen = generation
	s.registeredDeviceID = deviceID
	s.registeredNodeKey = request.NodeKey
	s.registeredDiscoKey = request.DiscoKey
	s.registrationMu.Unlock()
	s.cloud.nudgeStream()
	return nil
}

func (s *controlServer) buildMapResponse(snapshot mapSnapshot) *tailcfg.MapResponse {
	self := s.nodeFromCloud(snapshot.Self, snapshot, true)
	approved := snapshot.ApprovalState == ApprovalApproved
	peers := make([]*tailcfg.Node, 0, len(snapshot.Peers))
	if approved {
		for _, peer := range snapshot.Peers {
			if peer.ApprovalState == ApprovalApproved {
				peers = append(peers, s.nodeFromCloud(peer, snapshot, false))
			}
		}
	}
	profileName := snapshot.UserLogin
	if profileName == "" && snapshot.AccountLabel != "" {
		profileName = "acct-" + snapshot.AccountLabel + "@sulla"
	}
	profiles := []tailcfg.UserProfile{}
	if profileName != "" {
		profiles = append(profiles, tailcfg.UserProfile{ID: tailcfg.UserID(1), LoginName: profileName})
	}
	certDomains := []string{}
	if snapshot.CertDomain != "" {
		certDomains = append(certDomains, strings.TrimSuffix(snapshot.CertDomain, "."))
	}
	return &tailcfg.MapResponse{Node: self, DERPMap: s.derp.derpMap(), Peers: peers, DNSConfig: &tailcfg.DNSConfig{CertDomains: certDomains, Proxied: true}, PacketFilter: s.packetFilter(snapshot, approved), UserProfiles: profiles, Domain: "n.sulladesktop.com"}
}

func (s *controlServer) nodeFromCloud(device cloudDevice, snapshot mapSnapshot, self bool) *tailcfg.Node {
	authorized := device.ApprovalState == ApprovalApproved
	if self {
		authorized = snapshot.ApprovalState == ApprovalApproved
	}
	node := &tailcfg.Node{ID: tailcfg.NodeID(device.NodeID), StableID: tailcfg.StableNodeID(device.DeviceID), User: tailcfg.UserID(1), Key: device.NodePubKey, Machine: device.MachinePubKey, DiscoKey: device.DiscoPubKey, Endpoints: append([]netip.AddrPort(nil), device.Endpoints...), HomeDERP: tailcfg.DERPRegionID(900), MachineAuthorized: authorized}
	if device.DeviceName != "" {
		node.Hostinfo = (&tailcfg.Hostinfo{Hostname: device.DeviceName}).View()
	}
	if !device.NodePubKey.IsZero() {
		node.Cap = tailcfg.CurrentCapabilityVersion
	}
	if device.NodeLabel != "" && snapshot.AccountLabel != "" {
		node.Name = device.NodeLabel + "." + snapshot.AccountLabel + ".n.sulladesktop.com."
	}
	if device.IP4 != "" {
		if ip, err := netip.ParseAddr(device.IP4); err == nil && ip.Is4() {
			prefix := netip.PrefixFrom(ip, 32)
			node.Addresses = []netip.Prefix{prefix}
			node.AllowedIPs = []netip.Prefix{prefix}
		}
	}
	if self {
		node.CapMap = tailcfg.NodeCapMap{nodecap.DisableCaptivePortalDetection: {}, nodecap.HTTPS: {}}
	}
	return node
}

func (s *controlServer) packetFilter(snapshot mapSnapshot, approved bool) []tailcfg.FilterRule {
	if !approved {
		return []tailcfg.FilterRule{}
	}
	sources := make([]string, 0, len(snapshot.Peers))
	for _, peer := range snapshot.Peers {
		if peer.ApprovalState == ApprovalApproved && peer.IP4 != "" {
			if ip, err := netip.ParseAddr(peer.IP4); err == nil && ip.Is4() {
				sources = append(sources, ip.String())
			}
		}
	}
	if len(sources) == 0 {
		return []tailcfg.FilterRule{}
	}
	return []tailcfg.FilterRule{{SrcIPs: sources, DstPorts: []tailcfg.NetPortRange{{IP: "*", Ports: tailcfg.PortRangeAny}}}}
}

func (s *controlServer) mapDelta(previous, next mapSnapshot) *tailcfg.MapResponse {
	response := &tailcfg.MapResponse{}
	if previous.ApprovalState != next.ApprovalState || previous.AccountLabel != next.AccountLabel || !reflect.DeepEqual(previous.Self, next.Self) {
		response.Node = s.nodeFromCloud(next.Self, next, true)
	}
	before := make(map[int64]cloudDevice, len(previous.Peers))
	if previous.ApprovalState == ApprovalApproved {
		for _, peer := range previous.Peers {
			if peer.ApprovalState == ApprovalApproved {
				before[peer.NodeID] = peer
			}
		}
	}
	after := make(map[int64]cloudDevice, len(next.Peers))
	for _, peer := range next.Peers {
		if next.ApprovalState == ApprovalApproved && peer.ApprovalState == ApprovalApproved {
			after[peer.NodeID] = peer
			if old, ok := before[peer.NodeID]; !ok || previous.AccountLabel != next.AccountLabel || !reflect.DeepEqual(old, peer) {
				response.PeersChanged = append(response.PeersChanged, s.nodeFromCloud(peer, next, false))
			}
		}
	}
	for nodeID := range before {
		if _, ok := after[nodeID]; !ok {
			response.PeersRemoved = append(response.PeersRemoved, tailcfg.NodeID(nodeID))
		}
	}
	if len(response.PeersChanged) > 0 || len(response.PeersRemoved) > 0 || !reflect.DeepEqual(previous.Peers, next.Peers) || previous.ApprovalState != next.ApprovalState || previous.AccountLabel != next.AccountLabel || !reflect.DeepEqual(previous.Self, next.Self) {
		response.PacketFilter = s.packetFilter(next, next.ApprovalState == ApprovalApproved)
	}
	if previous.CertDomain != next.CertDomain || previous.UserLogin != next.UserLogin || previous.AccountLabel != next.AccountLabel {
		certDomains := []string{}
		if next.CertDomain != "" {
			certDomains = append(certDomains, strings.TrimSuffix(next.CertDomain, "."))
		}
		response.DNSConfig = &tailcfg.DNSConfig{CertDomains: certDomains, Proxied: true}
		profileName := next.UserLogin
		if profileName == "" && next.AccountLabel != "" {
			profileName = "acct-" + next.AccountLabel + "@sulla"
		}
		response.UserProfiles = []tailcfg.UserProfile{}
		if profileName != "" {
			response.UserProfiles = append(response.UserProfiles, tailcfg.UserProfile{ID: tailcfg.UserID(1), LoginName: profileName})
		}
	}
	return response
}

func (s *controlServer) handleSetDNS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request tailcfg.SetDNSRequest
	if err := decodeControlBody(r, &request); err != nil || !s.authenticatedLocalNode(r, request.NodeKey) {
		http.Error(w, "local control caller identity rejected", http.StatusForbidden)
		return
	}
	snapshot := s.store.snapshot()
	certDomain := strings.TrimSuffix(strings.TrimSpace(snapshot.CertDomain), ".")
	requestName := strings.TrimSuffix(strings.TrimSpace(request.Name), ".")
	challengePrefix := "_acme-challenge."
	hasChallengePrefix := len(requestName) >= len(challengePrefix) && strings.EqualFold(requestName[:len(challengePrefix)], challengePrefix)
	challengeDomain := normalizeDNSChallengeDomain(request.Name)
	if certDomain == "" || request.Type != "TXT" || !hasChallengePrefix || !strings.EqualFold(challengeDomain, certDomain) {
		http.Error(w, "DNS challenge is outside this device certificate domain", http.StatusForbidden)
		return
	}
	if s.cloud == nil {
		http.Error(w, "Cloud DNS challenge service is unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := s.cloud.setDNSChallenge(r.Context(), certDomain, request.Value); err != nil {
		http.Error(w, "Cloud DNS challenge update failed", http.StatusBadGateway)
		return
	}
	writeJSON(w, tailcfg.SetDNSResponse{})
}

func (s *controlServer) sanitizeDeviceName(deviceName string) string {
	deviceName = strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' || r == '\x00' {
			return -1
		}
		return r
	}, strings.TrimSpace(deviceName))
	runes := []rune(deviceName)
	if len(runes) > 200 {
		deviceName = string(runes[:200])
	} else {
		deviceName = string(runes)
	}
	if deviceName == "" {
		return "Sulla device"
	}
	return deviceName
}

func (s *controlServer) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request tailcfg.HealthChangeRequest
	if err := decodeControlBody(r, &request); err != nil || !s.authenticatedLocalNode(r, request.NodeKey) {
		http.Error(w, "local control caller identity rejected", http.StatusForbidden)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (s *controlServer) handleDERPAdmission(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request tailcfg.DERPAdmitClientRequest
	if err := decodeControlBody(r, &request); err != nil {
		http.Error(w, "invalid DERP admission request", http.StatusBadRequest)
		return
	}
	pinned, err := s.repo.pinnedNodeKey()
	response := tailcfg.DERPAdmitClientResponse{Allow: err == nil && pinned == request.NodePublic}
	writeJSON(w, response)
}

func (s *controlServer) machineFromRequest(r *http.Request) (key.MachinePublic, bool) {
	machine, ok := r.Context().Value(machineIdentityContextKey{}).(key.MachinePublic)
	return machine, ok && !machine.IsZero()
}

func (s *controlServer) authenticatedLocalNode(r *http.Request, requestKey key.NodePublic) bool {
	machine, ok := s.machineFromRequest(r)
	if !ok || requestKey.IsZero() {
		return false
	}
	if s.repo.verifyMachine(machine) != nil {
		return false
	}
	pinned, err := s.repo.pinnedNodeKey()
	return err == nil && pinned == requestKey
}

func decodeControlBody(r *http.Request, destination any) error {
	defer r.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(r.Body, maxControlBody))
	return decoder.Decode(destination)
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func (s *controlServer) shutdown(ctx context.Context, done <-chan error) error {
	s.stopRegistrationLoop()
	if s.server == nil {
		return nil
	}
	s.connMu.Lock()
	s.closing = true
	connections := make([]net.Conn, 0, len(s.connections))
	for conn := range s.connections {
		connections = append(connections, conn)
	}
	s.connections = make(map[net.Conn]struct{})
	s.connMu.Unlock()
	for _, conn := range connections {
		_ = conn.Close()
	}
	if err := s.server.Shutdown(ctx); err != nil {
		_ = s.listener.Close()
		return err
	}
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *controlServer) stopRegistrationLoop() {
	s.registrationMu.Lock()
	stop, done := s.registrationStop, s.registrationDone
	s.registrationStop = nil
	s.registrationMu.Unlock()
	if stop != nil {
		stop()
	}
	if done != nil {
		<-done
	}
}

func (s *controlServer) trackConnection(conn net.Conn) bool {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	if s.closing {
		return false
	}
	s.connections[conn] = struct{}{}
	return true
}

func (s *controlServer) untrackConnection(conn net.Conn) {
	s.connMu.Lock()
	delete(s.connections, conn)
	s.connMu.Unlock()
}

func controlPort(listener net.Listener) int {
	return listener.Addr().(*net.TCPAddr).Port
}

func controlAddress(listener net.Listener) string {
	return "http://127.0.0.1:" + strconv.Itoa(controlPort(listener))
}
