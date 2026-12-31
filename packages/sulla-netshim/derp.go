// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"tailscale.com/derp"
	"tailscale.com/derp/derpserver"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

const derpRegionID tailcfg.DERPRegionID = 900

type packetSender interface {
	SendPacket(peer key.NodePublic, payload []byte) error
}

type derpCloudForwarder struct {
	source key.NodePublic
	peer   key.NodePublic
	sender packetSender
}

func (f *derpCloudForwarder) ForwardPacket(src, dst key.NodePublic, payload derp.LoanedBytes) error {
	if src != f.source || dst != f.peer {
		return errors.New("DERP packet source or destination does not match its approved forwarder")
	}
	return f.sender.SendPacket(dst, payload.Clone())
}

func (f *derpCloudForwarder) String() string { return "sulla-cloud-relay" }

type derpBridge struct {
	mu        sync.Mutex
	server    *derpserver.Server
	http      *http.Server
	listener  net.Listener
	serveDone chan error
	meshConn  net.Conn
	mesh      *derp.Client
	meshKey   key.DERPMesh
	certName  string
	url       string
	peers     map[key.NodePublic]*derpCloudForwarder
	sender    packetSender
	latest    mapSnapshot
	localKey  key.NodePublic
	closed    bool
	logf      func(string, ...any)
}

func newDerpBridge(meshKeyText string, controlPort int, logfn func(string, ...any)) (*derpBridge, error) {
	logf := logfn
	if logf == nil {
		logf = log.Printf
	}
	meshKey, err := parseOrCreateMeshKey(meshKeyText)
	if err != nil {
		return nil, err
	}
	serverPrivate := key.NewNode()
	server := derpserver.New(serverPrivate, logger.Logf(logf))
	if err := server.SetMeshKey(meshKey.String()); err != nil {
		return nil, fmt.Errorf("configure DERP mesh key: %w", err)
	}
	certificate, certName, err := localDERPCertificate()
	if err != nil {
		return nil, err
	}
	listener, err := tlsListen(certificate)
	if err != nil {
		return nil, err
	}
	port := listener.Addr().(*net.TCPAddr).Port
	server.SetVerifyClientURL(fmt.Sprintf("http://127.0.0.1:%d/internal/derp-admit", controlPort))
	mux := http.NewServeMux()
	derpHandler := derpserver.Handler(server)
	mux.Handle("/derp", derpHandler)
	mux.Handle("/derp/", derpHandler)
	web := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	bridge := &derpBridge{server: server, http: web, listener: listener, serveDone: make(chan error, 1), meshKey: meshKey, certName: certName, url: "https://127.0.0.1:" + strconv.Itoa(port), peers: make(map[key.NodePublic]*derpCloudForwarder), logf: logf}
	if err := bridge.startMeshClient(); err != nil {
		listener.Close()
		server.Close()
		return nil, err
	}
	go func() {
		err := web.Serve(listener)
		if errors.Is(err, http.ErrServerClosed) || errors.Is(err, net.ErrClosed) {
			err = nil
		}
		bridge.serveDone <- err
	}()
	return bridge, nil
}

func parseOrCreateMeshKey(value string) (key.DERPMesh, error) {
	if value != "" {
		meshKey, err := key.ParseDERPMesh(value)
		if err != nil || meshKey.IsZero() {
			return key.DERPMesh{}, errors.New("MeshKey must be a non-zero 64-character hex key")
		}
		return meshKey, nil
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return key.DERPMesh{}, fmt.Errorf("generate ephemeral DERP mesh key: %w", err)
	}
	return key.ParseDERPMesh(hex.EncodeToString(raw[:]))
}

func localDERPCertificate() (tlsCertificate, string, error) {
	privateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tlsCertificate{}, "", fmt.Errorf("generate local DERP TLS key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tlsCertificate{}, "", fmt.Errorf("generate local DERP certificate serial: %w", err)
	}
	now := time.Now()
	template := &x509.Certificate{SerialNumber: serial, NotBefore: now.Add(-time.Minute), NotAfter: now.Add(365 * 24 * time.Hour), KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &privateKey.PublicKey, privateKey)
	if err != nil {
		return tlsCertificate{}, "", fmt.Errorf("create local DERP TLS certificate: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(privateKey)
	if err != nil {
		return tlsCertificate{}, "", fmt.Errorf("encode local DERP TLS private key: %w", err)
	}
	cert, err := makeTLSCertificate(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))
	if err != nil {
		return tlsCertificate{}, "", err
	}
	digest := sha256.Sum256(der)
	return cert, "sha256-raw:" + hex.EncodeToString(digest[:]), nil
}

func (b *derpBridge) startMeshClient() error {
	serverConn, clientConn := net.Pipe()
	serverBRW := bufio.NewReadWriter(bufio.NewReader(serverConn), bufio.NewWriter(serverConn))
	go b.server.Accept(context.Background(), serverConn, serverBRW, "127.0.0.1:0")
	clientBRW := bufio.NewReadWriter(bufio.NewReader(clientConn), bufio.NewWriter(clientConn))
	mesh, err := derp.NewClient(key.NewNode(), clientConn, clientBRW, logger.Logf(b.logf), derp.MeshKey(b.meshKey))
	if err != nil {
		serverConn.Close()
		clientConn.Close()
		return fmt.Errorf("create in-process DERP mesh client: %w", err)
	}
	b.meshConn, b.mesh = clientConn, mesh
	go b.drainMesh()
	return nil
}

func (b *derpBridge) drainMesh() {
	for {
		if _, err := b.mesh.Recv(); err != nil {
			return
		}
	}
}

func (b *derpBridge) OnSnapshot(snapshot mapSnapshot) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.latest = cloneMapSnapshot(snapshot)
	localKeyChanged := b.localKey != snapshot.Self.NodePubKey
	b.localKey = snapshot.Self.NodePubKey
	approved := make(map[key.NodePublic]struct{})
	if snapshot.ApprovalState == ApprovalApproved {
		for _, peer := range snapshot.Peers {
			if peer.ApprovalState == ApprovalApproved && !peer.NodePubKey.IsZero() && peer.NodePubKey != b.localKey {
				approved[peer.NodePubKey] = struct{}{}
			}
		}
	}
	for peer, forwarder := range b.peers {
		if _, ok := approved[peer]; !ok || b.sender == nil || localKeyChanged {
			b.server.RemovePacketForwarder(peer, forwarder)
			delete(b.peers, peer)
		}
	}
	if b.sender == nil {
		return
	}
	for peer := range approved {
		if _, exists := b.peers[peer]; exists {
			continue
		}
		forwarder := &derpCloudForwarder{source: b.localKey, peer: peer, sender: b.sender}
		b.peers[peer] = forwarder
		b.server.AddPacketForwarder(peer, forwarder)
	}
}

func (b *derpBridge) setPacketSender(sender packetSender) {
	b.mu.Lock()
	for peer, forwarder := range b.peers {
		b.server.RemovePacketForwarder(peer, forwarder)
	}
	b.peers = make(map[key.NodePublic]*derpCloudForwarder)
	b.sender = sender
	latest := cloneMapSnapshot(b.latest)
	b.mu.Unlock()
	b.OnSnapshot(latest)
}

func (b *derpBridge) forwardInbound(src, dst key.NodePublic, payload []byte) error {
	b.mu.Lock()
	mesh, local, closed := b.mesh, b.localKey, b.closed
	b.mu.Unlock()
	b.mu.Lock()
	_, approved := b.peers[src]
	b.mu.Unlock()
	if closed || mesh == nil || local.IsZero() || dst != local || src.IsZero() || !approved {
		return errors.New("DERP relay frame is not addressed to the pinned local node")
	}
	return mesh.ForwardPacket(src, dst, derp.LoanBytes(payload))
}

func (b *derpBridge) derpMap() *tailcfg.DERPMap {
	port := b.listener.Addr().(*net.TCPAddr).Port
	return &tailcfg.DERPMap{OmitDefaultRegions: true, Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{derpRegionID: {RegionID: derpRegionID, RegionCode: "sulla-cloud", RegionName: "Sulla Cloud", Nodes: []*tailcfg.DERPNode{{Name: "900a", RegionID: derpRegionID, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none", DERPPort: port, STUNPort: -1, CertName: b.certName}, {Name: "900b", RegionID: derpRegionID, HostName: "stun.cloudflare.com", STUNPort: 3478, STUNOnly: true}}}}}
}

func (b *derpBridge) close() error {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	if b.meshConn != nil {
		_ = b.meshConn.Close()
	}
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := b.http.Shutdown(ctx)
	_ = b.server.Close()
	serveErr := <-b.serveDone
	if err != nil {
		return err
	}
	return serveErr
}

// tlsCertificate keeps TLS implementation details private to this package.
type tlsCertificate struct{ certificate any }

func makeTLSCertificate(certPEM, keyPEM []byte) (tlsCertificate, error) {
	parsed, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tlsCertificate{}, fmt.Errorf("load local DERP TLS certificate: %w", err)
	}
	return tlsCertificate{certificate: parsed}, nil
}

func tlsListen(certificate tlsCertificate) (net.Listener, error) {
	cert, ok := certificate.certificate.(tls.Certificate)
	if !ok {
		return nil, errors.New("invalid local DERP TLS certificate")
	}
	listener, err := tls.Listen("tcp", net.JoinHostPort("127.0.0.1", "0"), &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
	if err != nil {
		return nil, fmt.Errorf("listen for local DERP TLS: %w", err)
	}
	return listener, nil
}
