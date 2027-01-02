// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"tailscale.com/types/key"
)

const (
	cloudRegisterPath = "/net/v1/devices/register"
	cloudStreamPath   = "/net/v1/stream"
	endpointDebounce  = 30 * time.Second
)

type cloudCredentials struct {
	token    string
	deviceID string
	proof    DeviceSessionProof
}

type cloudClient struct {
	baseURL    *url.URL
	httpClient *http.Client
	logf       func(string, ...any)
	store      *mapStore
	repo       *stateRepository
	cache      *netmapCache
	observer   interface{ OnSnapshot(mapSnapshot) }

	authMu       sync.Mutex
	mu           sync.RWMutex
	publishMu    sync.Mutex
	credentials  cloudCredentials
	streamCancel context.CancelFunc
	streamDone   chan struct{}
	streamConn   *websocket.Conn
	streamWake   chan struct{}
	closed       bool

	endpointMu         sync.Mutex
	endpointFlushMu    sync.Mutex
	endpointGeneration uint64
	desiredEndpoints   []string
	lastEndpointWrite  time.Time
	endpointTimer      *time.Timer
	endpointCancel     context.CancelFunc
}

func newCloudClient(cfg Config, store *mapStore, repo *stateRepository, cache *netmapCache, observer interface{ OnSnapshot(mapSnapshot) }) (*cloudClient, error) {
	base, err := url.Parse(strings.TrimSpace(cfg.CloudURL))
	if err != nil || base.Host == "" || base.Scheme != "https" {
		return nil, errors.New("CloudURL must be an absolute HTTPS URL")
	}
	base.Path = strings.TrimRight(base.Path, "/")
	base.RawQuery = ""
	base.Fragment = ""
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	return &cloudClient{baseURL: base, httpClient: client, logf: cfg.Logf, store: store, repo: repo, cache: cache, observer: observer, streamWake: make(chan struct{}, 1)}, nil
}

func (c *cloudClient) setAuth(token, deviceID string, proof DeviceSessionProof) error {
	if strings.TrimSpace(token) == "" || strings.TrimSpace(deviceID) == "" || proof == nil {
		return errors.New("Cloud auth requires an access token, device ID, and DeviceSessionProof callback")
	}
	c.authMu.Lock()
	defer c.authMu.Unlock()
	oldDone := c.stopStreamLocked()
	if oldDone != nil {
		<-oldDone
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return errors.New("Cloud client is stopped")
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	c.credentials = cloudCredentials{token: token, deviceID: deviceID, proof: proof}
	c.streamCancel, c.streamDone = cancel, done
	c.mu.Unlock()
	go func() {
		defer close(done)
		c.runStream(ctx)
	}()
	return nil
}

func (c *cloudClient) stopStream() {
	c.authMu.Lock()
	defer c.authMu.Unlock()
	if oldDone := c.stopStreamLocked(); oldDone != nil {
		<-oldDone
	}
}

// stopStreamLocked requires authMu and returns the previous stream's completion channel.
func (c *cloudClient) stopStreamLocked() <-chan struct{} {
	c.mu.Lock()
	if c.streamCancel != nil {
		c.streamCancel()
	}
	if c.streamConn != nil {
		_ = c.streamConn.Close(websocket.StatusNormalClosure, "auth updated")
		c.streamConn = nil
	}
	oldDone := c.streamDone
	c.streamCancel = nil
	c.streamDone = nil
	c.mu.Unlock()
	return oldDone
}

func (c *cloudClient) credentialsSnapshot() (cloudCredentials, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed {
		return cloudCredentials{}, errors.New("Cloud client is stopped")
	}
	if c.credentials.token == "" || c.credentials.deviceID == "" || c.credentials.proof == nil {
		return cloudCredentials{}, errors.New("Cloud auth is not configured")
	}
	return c.credentials, nil
}

func (c *cloudClient) nudgeStream() {
	select {
	case c.streamWake <- struct{}{}:
	default:
	}
}

func (c *cloudClient) register(ctx context.Context, req deviceRegisterRequest) (cloudRegistration, error) {
	var result cloudRegistration
	if err := c.requestJSON(ctx, http.MethodPost, cloudRegisterPath, req, &result); err != nil {
		return cloudRegistration{}, err
	}
	if result.DeviceID == "" || result.NodeID <= 0 || result.AccountLabel == "" || result.NodeLabel == "" {
		return cloudRegistration{}, errors.New("Cloud registration response is missing its device or network identity")
	}
	credentials, err := c.credentialsSnapshot()
	if err != nil {
		return cloudRegistration{}, err
	}
	if result.DeviceID != credentials.deviceID {
		return cloudRegistration{}, errors.New("Cloud registration returned a different device identity")
	}
	if result.AssignedIP4 != "" {
		ip, parseErr := netip.ParseAddr(result.AssignedIP4)
		if parseErr != nil || !ip.Is4() {
			return cloudRegistration{}, errors.New("Cloud registration returned an invalid IPv4 address")
		}
	}
	return result, nil
}

func (c *cloudClient) requestJSON(ctx context.Context, method, requestPath string, input, output any) error {
	credentials, err := c.credentialsSnapshot()
	if err != nil {
		return err
	}
	var body []byte
	if input != nil {
		body, err = json.Marshal(input)
		if err != nil {
			return fmt.Errorf("encode Cloud request: %w", err)
		}
	}
	requestURL := c.urlFor(requestPath)
	req, err := http.NewRequestWithContext(ctx, method, requestURL.String(), strings.NewReader(string(body)))
	if err != nil {
		return fmt.Errorf("create Cloud request: %w", err)
	}
	headers, err := credentials.proof(method, requestPath, body)
	if err != nil {
		return fmt.Errorf("create DeviceSessionProof: %w", err)
	}
	copyHeaders(req.Header, headers)
	req.Header.Set("Authorization", "Bearer "+credentials.token)
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	response, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("Cloud request %s failed: %w", requestPath, err)
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("Cloud request %s returned %s", requestPath, response.Status)
	}
	if output == nil {
		return nil
	}
	decoder := json.NewDecoder(http.MaxBytesReader(nil, response.Body, 4<<20))
	if err := decoder.Decode(output); err != nil {
		return fmt.Errorf("decode Cloud response: %w", err)
	}
	return nil
}

func (c *cloudClient) urlFor(requestPath string) *url.URL {
	u := *c.baseURL
	u.Path = strings.TrimRight(c.baseURL.Path, "/") + requestPath
	return &u
}

func (c *cloudClient) websocketRequest(requestPath string) (string, http.Header, error) {
	credentials, err := c.credentialsSnapshot()
	if err != nil {
		return "", nil, err
	}
	headers, err := credentials.proof(http.MethodGet, requestPath, nil)
	if err != nil {
		return "", nil, fmt.Errorf("create stream DeviceSessionProof: %w", err)
	}
	if headers == nil {
		headers = make(http.Header)
	} else {
		headers = headers.Clone()
	}
	headers.Set("Authorization", "Bearer "+credentials.token)
	u := c.urlFor(requestPath)
	u.Scheme = "wss"
	return u.String(), headers, nil
}

func copyHeaders(destination, source http.Header) {
	for name, values := range source {
		for _, value := range values {
			destination.Add(name, value)
		}
	}
}

func (c *cloudClient) setDNSChallenge(ctx context.Context, recordName, value string) error {
	domain := normalizeDNSChallengeDomain(recordName)
	if domain == "" || value == "" {
		return errors.New("invalid ACME DNS challenge")
	}
	return c.requestJSON(ctx, http.MethodPost, "/net/v1/dns-challenge", map[string]string{"recordName": domain, "value": value}, nil)
}

func normalizeDNSChallengeDomain(recordName string) string {
	domain := strings.TrimSuffix(strings.TrimSpace(recordName), ".")
	const challengePrefix = "_acme-challenge."
	if len(domain) >= len(challengePrefix) && strings.EqualFold(domain[:len(challengePrefix)], challengePrefix) {
		domain = domain[len(challengePrefix):]
	}
	return domain
}

func (c *cloudClient) approveDevice(ctx context.Context, deviceID, action string) error {
	if deviceID == "" || (action != "approve" && action != "deny" && action != "revoke") {
		return errors.New("invalid device approval action")
	}
	return c.requestJSON(ctx, http.MethodPost, "/net/v1/devices/"+url.PathEscape(deviceID)+"/"+action, map[string]any{}, nil)
}

func (c *cloudClient) listDevices(ctx context.Context) ([]Device, error) {
	var response struct {
		Devices []cloudListedDevice `json:"devices"`
	}
	if err := c.requestJSON(ctx, http.MethodGet, "/net/v1/devices", nil, &response); err != nil {
		return nil, err
	}
	devices := make([]Device, 0, len(response.Devices))
	for _, listed := range response.Devices {
		devices = append(devices, listed.toDevice())
	}
	return devices, nil
}

func (c *cloudClient) queueEndpoints(endpoints []netip.AddrPort) uint64 {
	values := canonicalEndpointStrings(endpoints)
	c.endpointMu.Lock()
	c.mu.RLock()
	closed := c.closed
	c.mu.RUnlock()
	if closed {
		generation := c.endpointGeneration
		c.endpointMu.Unlock()
		return generation
	}
	if slices.Equal(values, c.desiredEndpoints) {
		generation := c.endpointGeneration
		c.endpointMu.Unlock()
		return generation
	}
	c.desiredEndpoints = values
	c.endpointGeneration++
	generation := c.endpointGeneration
	delay := endpointDebounce
	if remaining := time.Until(c.lastEndpointWrite.Add(endpointDebounce)); !c.lastEndpointWrite.IsZero() && remaining > delay {
		delay = remaining
	}
	if c.endpointTimer != nil {
		c.endpointTimer.Stop()
	}
	c.endpointTimer = time.AfterFunc(delay, func() { c.flushEndpoints(generation) })
	c.endpointMu.Unlock()
	return generation
}

func canonicalEndpointStrings(endpoints []netip.AddrPort) []string {
	values := canonicalEndpoints(endpoints)
	stringValues := make([]string, 0, len(values))
	for _, endpoint := range values {
		stringValues = append(stringValues, endpoint.String())
	}
	return stringValues
}

func canonicalEndpoints(endpoints []netip.AddrPort) []netip.AddrPort {
	values := make([]netip.AddrPort, 0, len(endpoints))
	for _, endpoint := range endpoints {
		if endpoint.IsValid() {
			values = append(values, endpoint)
		}
	}
	slices.SortFunc(values, func(left, right netip.AddrPort) int {
		return strings.Compare(left.String(), right.String())
	})
	values = slices.Compact(values)
	if len(values) > 32 {
		values = values[:32]
	}
	return values
}

func (c *cloudClient) noteRegisteredEndpoints(endpoints []netip.AddrPort, generation uint64) {
	values := canonicalEndpointStrings(endpoints)
	c.endpointMu.Lock()
	c.lastEndpointWrite = time.Now()
	if generation == c.endpointGeneration {
		c.desiredEndpoints = values
		c.endpointGeneration++
		if c.endpointTimer != nil {
			c.endpointTimer.Stop()
			c.endpointTimer = nil
		}
	}
	c.endpointMu.Unlock()
}

func (c *cloudClient) flushEndpoints(generation uint64) {
	c.endpointFlushMu.Lock()
	defer c.endpointFlushMu.Unlock()
	c.endpointMu.Lock()
	if generation != c.endpointGeneration {
		c.endpointMu.Unlock()
		return
	}
	c.mu.RLock()
	closed := c.closed
	c.mu.RUnlock()
	if closed {
		c.endpointTimer = nil
		c.endpointMu.Unlock()
		return
	}
	c.endpointTimer = nil
	if remaining := time.Until(c.lastEndpointWrite.Add(endpointDebounce)); !c.lastEndpointWrite.IsZero() && remaining > 0 {
		c.endpointTimer = time.AfterFunc(remaining, func() { c.flushEndpoints(generation) })
		c.endpointMu.Unlock()
		return
	}
	endpoints := make([]string, len(c.desiredEndpoints))
	copy(endpoints, c.desiredEndpoints)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	c.endpointCancel = cancel
	c.endpointMu.Unlock()
	credentials, err := c.credentialsSnapshot()
	if err == nil {
		path := "/net/v1/devices/" + url.PathEscape(credentials.deviceID) + "/endpoints"
		err = c.requestJSON(ctx, http.MethodPut, path, map[string][]string{"endpoints": endpoints}, nil)
	}
	c.endpointMu.Lock()
	c.mu.RLock()
	closed = c.closed
	c.mu.RUnlock()
	if generation == c.endpointGeneration {
		c.endpointCancel = nil
		if err == nil {
			c.lastEndpointWrite = time.Now()
		} else if !closed && c.endpointTimer == nil {
			c.endpointTimer = time.AfterFunc(endpointDebounce, func() { c.flushEndpoints(generation) })
		}
	}
	c.endpointMu.Unlock()
	cancel()
	if err != nil && c.logf != nil {
		c.logf("sulla-netshim: endpoint update deferred: %v", err)
	}
}

func (c *cloudClient) runStream(ctx context.Context) {
	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	attempt := 0
	for ctx.Err() == nil {
		if err := c.streamOnce(ctx); err == nil {
			attempt = 0
		} else if ctx.Err() == nil && c.logf != nil {
			c.logf("sulla-netshim: Cloud stream disconnected: %v", err)
		}
		c.setCloudReachable(false)
		if ctx.Err() != nil {
			return
		}
		ceiling := 5 * time.Second * time.Duration(1<<min(attempt, 4))
		if ceiling > time.Minute {
			ceiling = time.Minute
		}
		if attempt == 0 {
			ceiling = 5 * time.Second
		}
		delay := time.Second + time.Duration(rng.Int63n(max(int64(time.Second), int64(ceiling-time.Second)+1)))
		if delay > time.Minute {
			delay = time.Minute
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-c.streamWake:
			timer.Stop()
			attempt = 0
		case <-timer.C:
			attempt++
		}
	}
}

func (c *cloudClient) streamOnce(ctx context.Context) error {
	requestURL, headers, err := c.websocketRequest(cloudStreamPath)
	if err != nil {
		return err
	}
	credentials, err := c.credentialsSnapshot()
	if err != nil {
		return err
	}
	conn, _, err := websocket.Dial(ctx, requestURL, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return fmt.Errorf("connect Cloud stream: %w", err)
	}
	c.mu.Lock()
	if c.closed || ctx.Err() != nil {
		c.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "stream cancelled")
		return context.Canceled
	}
	c.streamConn = conn
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		if c.streamConn == conn {
			c.streamConn = nil
		}
		c.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "stream ended")
	}()
	current := c.store.snapshot()
	hello, err := json.Marshal(map[string]any{"type": "hello", "deviceId": credentials.deviceID, "lastRevision": current.Revision})
	if err != nil {
		return err
	}
	if err := conn.Write(ctx, websocket.MessageText, hello); err != nil {
		return fmt.Errorf("send Cloud stream hello: %w", err)
	}
	c.setCloudReachable(true)
	for {
		messageType, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		if messageType != websocket.MessageText {
			return errors.New("Cloud map stream sent a non-text message")
		}
		var message cloudStreamMessage
		if err := json.Unmarshal(data, &message); err != nil {
			return fmt.Errorf("decode Cloud map stream: %w", err)
		}
		if err := c.applyStreamMessage(message); err != nil && c.logf != nil {
			c.logf("sulla-netshim: ignored invalid Cloud map update: %v", err)
		}
	}
}

func (c *cloudClient) applyRegistration(reg cloudRegistration, req deviceRegisterRequest) error {
	c.publishMu.Lock()
	defer c.publishMu.Unlock()
	current := c.store.snapshot()
	if current.Revision > reg.Revision {
		return nil
	}
	self := reg.Self
	if self.NodeID == 0 {
		self = cloudDevice{DeviceID: reg.DeviceID, NodeID: reg.NodeID, NodeLabel: reg.NodeLabel, NodePubKey: req.NodePubKey, MachinePubKey: req.MachinePubKey, DiscoPubKey: req.DiscoPubKey, IP4: reg.AssignedIP4, Endpoints: append([]netip.AddrPort(nil), req.Endpoints...), DeviceName: req.DeviceName, DeviceType: req.DeviceType, ApprovalState: reg.ApprovalState}
	}
	if self.IP4 == "" {
		self.IP4 = reg.AssignedIP4
	}
	if self.DeviceName == "" {
		self.DeviceName = req.DeviceName
	}
	if self.NodePubKey.IsZero() {
		self.NodePubKey = req.NodePubKey
	}
	if self.MachinePubKey.IsZero() {
		self.MachinePubKey = req.MachinePubKey
	}
	if self.DiscoPubKey.IsZero() {
		self.DiscoPubKey = req.DiscoPubKey
	}
	if self.ApprovalState == "" {
		self.ApprovalState = reg.ApprovalState
	}
	if self.NodeID <= 0 {
		self.NodeID = reg.NodeID
	}
	if self.DeviceID == "" {
		self.DeviceID = reg.DeviceID
	}
	login := reg.UserLogin
	if login == "" {
		login = "acct-" + reg.AccountLabel + "@sulla"
	}
	dnsName := reg.DNSName
	if dnsName == "" {
		dnsName = reg.NodeLabel + "." + reg.AccountLabel + ".n.sulladesktop.com"
	}
	certDomain := reg.CertDomain
	if certDomain == "" {
		certDomain = dnsName
	}
	next := mapSnapshot{Revision: reg.Revision, EventSeq: current.EventSeq + 1, Self: self, Peers: approvedPeers(reg.Peers), ApprovalState: reg.ApprovalState, AccountLabel: reg.AccountLabel, DNSName: dnsName, CertDomain: certDomain, UserLogin: login, CloudReachable: true, UpdatedAt: time.Now()}
	c.publishLocked(next)
	return nil
}

func (c *cloudClient) applyStreamMessage(message cloudStreamMessage) error {
	c.publishMu.Lock()
	defer c.publishMu.Unlock()
	if message.Type == "approval-request" || message.Type == "approval-resolved" {
		updatedAt := time.Now()
		c.store.update(func(current *mapSnapshot) bool {
			if message.Revision != 0 && message.Revision < current.Revision {
				return false
			}
			current.Revision = max(current.Revision, message.Revision)
			current.EventSeq++
			current.CloudReachable = true
			current.UpdatedAt = updatedAt
			return true
		})
		return nil
	}
	current := c.store.snapshot()
	if message.Revision != 0 && message.Revision < current.Revision {
		return nil
	}
	next := current
	next.Revision = max(current.Revision, message.Revision)
	next.EventSeq = current.EventSeq + 1
	next.CloudReachable = true
	next.UpdatedAt = time.Now()
	switch message.Type {
	case "snapshot":
		if message.Self.hasSnapshotData() {
			next = message.Self.applyTo(next)
		}
		if message.Self.ApprovalState != "" {
			next.ApprovalState = message.Self.ApprovalState
		}
		next.Peers = approvedPeers(message.Peers)
	case "peer-upsert":
		if message.Peer.NodeID <= 0 {
			return errors.New("peer update has no node ID")
		}
		peers := make([]cloudDevice, 0, len(next.Peers)+1)
		for _, peer := range next.Peers {
			if peer.NodeID != message.Peer.NodeID && (message.Peer.DeviceID == "" || peer.DeviceID != message.Peer.DeviceID) {
				peers = append(peers, peer)
			}
		}
		if message.Peer.ApprovalState == ApprovalApproved && next.ApprovalState == ApprovalApproved {
			peers = append(peers, message.Peer)
		}
		next.Peers = peers
	case "peer-removed":
		peers := make([]cloudDevice, 0, len(next.Peers))
		for _, peer := range next.Peers {
			if peer.NodeID != message.NodeID && (message.DeviceID == "" || peer.DeviceID != message.DeviceID) {
				peers = append(peers, peer)
			}
		}
		next.Peers = peers
	case "self-state":
		if message.ApprovalState == "" {
			return errors.New("self-state update has no approval state")
		}
		next.ApprovalState = message.ApprovalState
		next.Self.ApprovalState = message.ApprovalState
		if message.ApprovalState != ApprovalApproved {
			next.Peers = nil
		}
	default:
		return fmt.Errorf("unknown Cloud stream message type %q", message.Type)
	}
	c.publishLocked(next)
	return nil
}

func approvedPeers(peers []cloudDevice) []cloudDevice {
	approved := make([]cloudDevice, 0, len(peers))
	for _, peer := range peers {
		if peer.ApprovalState == ApprovalApproved && peer.NodeID > 0 && !peer.NodePubKey.IsZero() {
			approved = append(approved, peer)
		}
	}
	return approved
}

func (c *cloudClient) publish(snapshot mapSnapshot) {
	c.publishMu.Lock()
	defer c.publishMu.Unlock()
	c.publishLocked(snapshot)
}

func (c *cloudClient) publishLocked(snapshot mapSnapshot) {
	if snapshot.ApprovalState == "" {
		snapshot.ApprovalState = ApprovalWaiting
	}
	snapshot.UpdatedAt = time.Now()
	committed := false
	snapshot, _ = c.store.update(func(current *mapSnapshot) bool {
		if snapshot.Revision < current.Revision {
			return false
		}
		if snapshot.Self.NodePubKey.IsZero() {
			snapshot.Self.NodePubKey = current.Self.NodePubKey
		}
		if snapshot.Self.MachinePubKey.IsZero() {
			snapshot.Self.MachinePubKey = current.Self.MachinePubKey
		}
		if snapshot.Self.DiscoPubKey.IsZero() {
			snapshot.Self.DiscoPubKey = current.Self.DiscoPubKey
		}
		if snapshot.Self.DeviceName == "" {
			snapshot.Self.DeviceName = current.Self.DeviceName
		}
		if snapshot.Self.DeviceType == "" {
			snapshot.Self.DeviceType = current.Self.DeviceType
		}
		*current = cloneMapSnapshot(snapshot)
		committed = true
		return true
	})
	if !committed {
		return
	}
	if c.observer != nil {
		c.observer.OnSnapshot(cloneMapSnapshot(snapshot))
	}
	if err := c.repo.setApprovalState(snapshot.ApprovalState); err != nil && c.logf != nil {
		c.logf("sulla-netshim: persist approval state: %v", err)
	}
	if snapshot.ApprovalState == ApprovalApproved {
		if err := c.cache.save(snapshot, snapshot.UpdatedAt); err != nil && c.logf != nil {
			c.logf("sulla-netshim: persist public netmap cache: %v", err)
		}
	} else if err := c.cache.clear(); err != nil && c.logf != nil {
		c.logf("sulla-netshim: clear revoked netmap cache: %v", err)
	}
}

func (c *cloudClient) setCloudReachable(reachable bool) {
	c.store.update(func(current *mapSnapshot) bool {
		if current.CloudReachable == reachable {
			return false
		}
		current.CloudReachable = reachable
		current.UpdatedAt = time.Now()
		return true
	})
}

func (c *cloudClient) resetEndpoints() {
	c.endpointMu.Lock()
	if c.endpointTimer != nil {
		c.endpointTimer.Stop()
		c.endpointTimer = nil
	}
	if c.endpointCancel != nil {
		c.endpointCancel()
		c.endpointCancel = nil
	}
	c.desiredEndpoints = nil
	c.lastEndpointWrite = time.Time{}
	c.endpointGeneration++
	c.endpointMu.Unlock()

	c.endpointFlushMu.Lock()
	c.endpointFlushMu.Unlock()
}

func (c *cloudClient) close() {
	c.mu.Lock()
	c.closed = true
	if c.streamCancel != nil {
		c.streamCancel()
	}
	if c.streamConn != nil {
		_ = c.streamConn.Close(websocket.StatusNormalClosure, "shim stopped")
		c.streamConn = nil
	}
	done := c.streamDone
	c.mu.Unlock()
	c.endpointMu.Lock()
	if c.endpointTimer != nil {
		c.endpointTimer.Stop()
		c.endpointTimer = nil
	}
	if c.endpointCancel != nil {
		c.endpointCancel()
		c.endpointCancel = nil
	}
	c.endpointGeneration++
	c.endpointMu.Unlock()
	if done != nil {
		<-done
	}
}

type deviceRegisterRequest struct {
	DeviceName    string            `json:"deviceName"`
	DeviceType    string            `json:"deviceType"`
	NodePubKey    key.NodePublic    `json:"nodePubKey"`
	DiscoPubKey   key.DiscoPublic   `json:"discoPubKey"`
	MachinePubKey key.MachinePublic `json:"machinePubKey"`
	Endpoints     []netip.AddrPort  `json:"endpoints"`
}

func (r deviceRegisterRequest) MarshalJSON() ([]byte, error) {
	if r.Endpoints == nil {
		r.Endpoints = make([]netip.AddrPort, 0)
	}
	type wireDeviceRegisterRequest deviceRegisterRequest
	return json.Marshal(wireDeviceRegisterRequest(r))
}
