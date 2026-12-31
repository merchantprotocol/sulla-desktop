// SPDX-License-Identifier: GPL-2.0-or-later
//
// The ts2021 upgrade sequence below follows the public Tailscale controlhttp
// protocol. Adapted from tailscale.com/control/controlhttp/controlhttpserver.
// Copyright (c) Tailscale Inc & contributors; BSD-3-Clause.

package netshim

import (
	"context"
	"encoding/base64"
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
	"tailscale.com/control/controlbase"
	"tailscale.com/net/netutil"
	"tailscale.com/tailcfg"
	"tailscale.com/tailcfg/nodecap"
	"tailscale.com/types/key"
)

const (
	controlUpgradePath     = "/ts2021"
	controlHandshakeHeader = "X-Tailscale-Handshake"
	controlUpgradeValue    = "tailscale-control-protocol"
	maxControlBody         = 4 << 20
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
	registeredDeviceID string
	registeredNodeKey  key.NodePublic
	registeredDiscoKey key.DiscoPublic
	connMu             sync.Mutex
	connections        map[net.Conn]struct{}
	closing            bool
}

func newControlServer(repo *stateRepository, cloud *cloudClient, store *mapStore, derp *derpBridge, keys tailcfgKeyState, cfg Config) *controlServer {
	deviceType := cfg.DeviceType
	if deviceType == "" {
		deviceType = "mac"
	}
	return &controlServer{repo: repo, cloud: cloud, store: store, derp: derp, keys: keys, deviceName: cfg.DeviceName, deviceType: deviceType, logf: cfg.Logf, connections: make(map[net.Conn]struct{})}
}

func (s *controlServer) serve(listener net.Listener) <-chan error {
	s.listener = listener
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
	response := tailcfg.OverTLSPublicKeyResponse{PublicKey: s.keys.MachinePublic}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(response)
}

func (s *controlServer) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet || !strings.EqualFold(r.Header.Get("Upgrade"), controlUpgradeValue) {
		http.Error(w, "ts2021 upgrade required", http.StatusUpgradeRequired)
		return
	}
	encoded := r.Header.Get(controlHandshakeHeader)
	if encoded == "" {
		http.Error(w, "missing Tailscale handshake", http.StatusBadRequest)
		return
	}
	init, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(init) != 101 {
		http.Error(w, "invalid Tailscale handshake", http.StatusBadRequest)
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "HTTP/1 connection hijacking unavailable", http.StatusBadRequest)
		return
	}
	w.Header().Set("Upgrade", controlUpgradeValue)
	w.Header().Set("Connection", "upgrade")
	w.WriteHeader(http.StatusSwitchingProtocols)
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	if err := buffered.Flush(); err != nil {
		return
	}
	conn = netutil.NewDrainBufConn(conn, buffered.Reader)
	if !s.trackConnection(conn) {
		return
	}
	defer s.untrackConnection(conn)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	noiseConn, err := controlbase.Server(ctx, conn, s.keys.MachinePrivate, init)
	cancel()
	if err != nil {
		if s.logf != nil {
			s.logf("sulla-netshim: ts2021 handshake failed: %v", err)
		}
		return
	}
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
	current := s.store.snapshot()
	current.Self.NodePubKey = request.NodeKey
	current.Self.MachinePubKey = machine
	current.Self.DeviceName = deviceName
	current.Self.DeviceType = s.deviceType
	if current.ApprovalState == "" {
		current.ApprovalState = ApprovalWaiting
	}
	current.Self.ApprovalState = current.ApprovalState
	s.store.replace(current)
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
	if s.cloud != nil {
		endpointGeneration = s.cloud.queueEndpoints(request.Endpoints)
	}
	if machine, ok := s.machineFromRequest(r); ok {
		current := s.store.snapshot()
		current.Self.NodePubKey = request.NodeKey
		current.Self.MachinePubKey = machine
		if !request.DiscoKey.IsZero() {
			current.Self.DiscoPubKey = request.DiscoKey
		}
		s.store.replace(current)
		if err := s.registerWithCloud(r.Context(), machine, request, endpointGeneration); err != nil && s.logf != nil {
			s.logf("sulla-netshim: Cloud registration pending: %v", err)
		}
	}
	current := s.store.snapshot()
	response := s.buildMapResponse(current)
	w.Header().Set("Content-Type", "application/json")
	if !request.Stream {
		_ = writeMapResponse(w, response)
		return
	}
	if err := encodeMapResponse(w, response); err != nil {
		return
	}
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
	previous := current
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		waitCtx, cancelWait := context.WithCancel(r.Context())
		updates := make(chan struct {
			snapshot mapSnapshot
			err      error
		}, 1)
		go func(revision int64) {
			next, err := s.store.wait(waitCtx, revision)
			updates <- struct {
				snapshot mapSnapshot
				err      error
			}{snapshot: next, err: err}
		}(previous.Revision)
		select {
		case <-r.Context().Done():
			cancelWait()
			return
		case <-ticker.C:
			cancelWait()
			if err := json.NewEncoder(w).Encode(tailcfg.MapResponse{KeepAlive: true}); err != nil {
				return
			}
		case update := <-updates:
			cancelWait()
			if update.err != nil {
				return
			}
			next := update.snapshot
			if s.sameMapState(previous, next) {
				previous = next
				continue
			}
			delta := s.mapDelta(previous, next)
			if err := encodeMapResponse(w, delta); err != nil {
				return
			}
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			previous = next
		}
	}
}

func (s *controlServer) sameMapState(previous, next mapSnapshot) bool {
	return previous.ApprovalState == next.ApprovalState &&
		previous.AccountLabel == next.AccountLabel &&
		previous.CertDomain == next.CertDomain &&
		previous.UserLogin == next.UserLogin &&
		reflect.DeepEqual(previous.Self, next.Self) &&
		reflect.DeepEqual(previous.Peers, next.Peers)
}

func (s *controlServer) registerWithCloud(ctx context.Context, machine key.MachinePublic, request tailcfg.MapRequest, endpointGeneration uint64) error {
	if s.cloud == nil || request.DiscoKey.IsZero() {
		return nil
	}
	credentials, err := s.cloud.credentialsSnapshot()
	if err != nil {
		return err
	}
	s.registrationMu.Lock()
	defer s.registrationMu.Unlock()
	if s.registeredDeviceID == credentials.deviceID && s.registeredNodeKey == request.NodeKey && s.registeredDiscoKey == request.DiscoKey {
		return nil
	}
	snapshot := s.store.snapshot()
	deviceName := snapshot.Self.DeviceName
	if deviceName == "" {
		deviceName = s.deviceName
	}
	regRequest := deviceRegisterRequest{
		DeviceName:    deviceName,
		DeviceType:    s.deviceType,
		NodePubKey:    request.NodeKey,
		DiscoPubKey:   request.DiscoKey,
		MachinePubKey: machine,
		Endpoints:     append([]netip.AddrPort(nil), request.Endpoints...),
	}
	registration, err := s.cloud.register(ctx, regRequest)
	if err != nil {
		return err
	}
	if err := s.cloud.applyRegistration(registration, regRequest); err != nil {
		return err
	}
	s.cloud.noteRegisteredEndpoints(regRequest.Endpoints, endpointGeneration)
	s.registeredDeviceID = registration.DeviceID
	s.registeredNodeKey = request.NodeKey
	s.registeredDiscoKey = request.DiscoKey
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
	node := &tailcfg.Node{ID: tailcfg.NodeID(device.NodeID), StableID: tailcfg.StableNodeID(device.DeviceID), Key: device.NodePubKey, Machine: device.MachinePubKey, DiscoKey: device.DiscoPubKey, Endpoints: append([]netip.AddrPort(nil), device.Endpoints...), MachineAuthorized: authorized}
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
		response.PacketFilter = s.packetFilter(next, next.ApprovalState == ApprovalApproved)
	}
	before := make(map[int64]cloudDevice, len(previous.Peers))
	for _, peer := range previous.Peers {
		before[peer.NodeID] = peer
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
	if previous.CertDomain != next.CertDomain || previous.UserLogin != next.UserLogin {
		certDomains := []string{}
		if next.CertDomain != "" {
			certDomains = append(certDomains, strings.TrimSuffix(next.CertDomain, "."))
		}
		response.DNSConfig = &tailcfg.DNSConfig{CertDomains: certDomains, Proxied: true}
		if next.UserLogin != "" {
			response.UserProfiles = []tailcfg.UserProfile{{ID: tailcfg.UserID(1), LoginName: next.UserLogin}}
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
	certDomain := strings.TrimSuffix(snapshot.CertDomain, ".")
	expectedName := "_acme-challenge." + certDomain
	if certDomain == "" || request.Type != "TXT" || strings.TrimSuffix(request.Name, ".") != expectedName {
		http.Error(w, "DNS challenge is outside this device certificate domain", http.StatusForbidden)
		return
	}
	if s.cloud == nil {
		http.Error(w, "Cloud DNS challenge service is unavailable", http.StatusServiceUnavailable)
		return
	}
	if err := s.cloud.setDNSChallenge(r.Context(), expectedName, request.Value); err != nil {
		http.Error(w, "Cloud DNS challenge update failed", http.StatusBadGateway)
		return
	}
	writeJSON(w, tailcfg.SetDNSResponse{})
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

func writeMapResponse(w http.ResponseWriter, response *tailcfg.MapResponse) error {
	return encodeMapResponse(w, response)
}

func encodeMapResponse(w io.Writer, response *tailcfg.MapResponse) error {
	b, err := json.Marshal(response)
	if err != nil {
		return err
	}
	if response.PacketFilter != nil && len(response.PacketFilter) == 0 {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(b, &fields); err != nil {
			return err
		}
		fields["PacketFilter"] = json.RawMessage("[]")
		b, err = json.Marshal(fields)
		if err != nil {
			return err
		}
	}
	_, err = w.Write(append(b, '\n'))
	return err
}

func (s *controlServer) shutdown(ctx context.Context, done <-chan error) error {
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
