// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"tailscale.com/derp"
	"tailscale.com/types/key"
)

type recordedPacket struct {
	peer    key.NodePublic
	payload []byte
}

type recordingPacketSender struct{ packets []recordedPacket }

func (s *recordingPacketSender) SendPacket(peer key.NodePublic, payload []byte) error {
	s.packets = append(s.packets, recordedPacket{peer: peer, payload: append([]byte(nil), payload...)})
	return nil
}

func TestLocalDERPTLSCertificatePinAndApprovedPacketForwarding(t *testing.T) {
	bridge, err := newDerpBridge("", 0, func(string, ...any) {})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := bridge.close(); err != nil {
			t.Errorf("close DERP bridge: %v", err)
		}
	}()

	address := strings.TrimPrefix(bridge.url, "https://")
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: time.Second}, "tcp", address, &tls.Config{
		InsecureSkipVerify: true,
		VerifyConnection: func(state tls.ConnectionState) error {
			if len(state.PeerCertificates) != 1 {
				return errors.New("unexpected local DERP certificate chain")
			}
			certificate := state.PeerCertificates[0]
			if err := certificate.VerifyHostname("127.0.0.1"); err != nil {
				return err
			}
			digest := sha256.Sum256(certificate.Raw)
			if got := "sha256-raw:" + hex.EncodeToString(digest[:]); got != bridge.certName {
				return errors.New("local DERP certificate pin mismatch")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()

	sender := &recordingPacketSender{}
	bridge.setPacketSender(sender)
	local := key.NewNode().Public()
	approved := key.NewNode().Public()
	pending := key.NewNode().Public()
	bridge.OnSnapshot(mapSnapshot{
		ApprovalState: ApprovalApproved,
		Self:          cloudDevice{NodePubKey: local},
		Peers: []cloudDevice{
			{NodePubKey: approved, ApprovalState: ApprovalApproved},
			{NodePubKey: pending, ApprovalState: ApprovalPending},
		},
	})

	bridge.mu.Lock()
	forwarder := bridge.peers[approved]
	_, pendingForwarderExists := bridge.peers[pending]
	bridge.mu.Unlock()
	if forwarder == nil || pendingForwarderExists {
		t.Fatalf("DERP forwarder state: approved=%v pending=%v; want approved only", forwarder != nil, pendingForwarderExists)
	}
	payload := []byte("approved-peer-packet")
	if err := forwarder.ForwardPacket(local, approved, derp.LoanBytes(payload)); err != nil {
		t.Fatal(err)
	}
	if len(sender.packets) != 1 || sender.packets[0].peer != approved || !bytes.Equal(sender.packets[0].payload, payload) {
		t.Fatalf("forwarded packets = %#v, want one approved peer packet", sender.packets)
	}
	if err := forwarder.ForwardPacket(local, pending, derp.LoanBytes(payload)); err == nil {
		t.Fatal("packet to a pending peer was forwarded")
	}

	bridge.OnSnapshot(mapSnapshot{
		ApprovalState: ApprovalPending,
		Self:          cloudDevice{NodePubKey: local},
		Peers:         []cloudDevice{{NodePubKey: approved, ApprovalState: ApprovalApproved}},
	})
	bridge.mu.Lock()
	remaining := len(bridge.peers)
	bridge.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("forwarders after self became pending = %d, want zero", remaining)
	}
}
