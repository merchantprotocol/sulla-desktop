// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"testing"
	"time"

	"tailscale.com/control/controlbase"
	"tailscale.com/types/key"
)

func TestTS2021ControlbaseHandshakeOverLoopbackUpgrade(t *testing.T) {
	serverPrivate := key.NewMachine()
	control := newControlServer(nil, nil, nil, nil, tailcfgKeyState{
		MachinePrivate: serverPrivate,
		MachinePublic:  serverPrivate.Public(),
	}, Config{})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := control.serve(listener)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := control.shutdown(ctx, done); err != nil {
			t.Errorf("shutdown control server: %v", err)
		}
	})

	clientMachine := key.NewMachine()
	init, continueHandshake, err := controlbase.ClientDeferred(clientMachine, serverPrivate.Public(), 1)
	if err != nil {
		t.Fatal(err)
	}
	client, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	request := fmt.Sprintf("GET /ts2021 HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: tailscale-control-protocol\r\nX-Tailscale-Handshake: %s\r\n\r\n",
		listener.Addr().String(), base64.StdEncoding.EncodeToString(init))
	if _, err := client.Write([]byte(request)); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReaderSize(client, 1), &http.Request{Method: http.MethodGet})
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("upgrade response = %s, want 101 Switching Protocols", response.Status)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	secure, err := continueHandshake(ctx, client)
	if err != nil {
		t.Fatal(err)
	}
	defer secure.Close()
	if secure.ProtocolVersion() != 1 {
		t.Fatalf("negotiated control protocol = %d, want ts2021 version 1", secure.ProtocolVersion())
	}
	if secure.Peer() != serverPrivate.Public() {
		t.Fatal("client did not authenticate the persisted local control key")
	}
}
