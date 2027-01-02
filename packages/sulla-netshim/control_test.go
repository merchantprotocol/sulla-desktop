// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"bufio"
	"context"
 "bytes"
 "encoding/binary"
 "encoding/json"
 "io"
 "net/http/httptest"
 "net/netip"
 "reflect"

 "golang.org/x/net/http2"
 "tailscale.com/control/controlhttp"
 "tailscale.com/tailcfg"
 "tailscale.com/util/zstdframe"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"testing"
	"time"

	"tailscale.com/control/controlbase"
	"tailscale.com/types/key"
)

// Story: Jonathon can connect the built-in client through the legacy GET Noise upgrade.
// Asked: 2027-01-01 · Source: epic brief, story 2; preserved existing compatibility coverage.
// Catches: failure of the legacy authenticated loopback upgrade.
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

type controlHarness struct {
 control *controlServer
 http2 *http2.ClientConn
 baseURL string
 machine key.MachinePrivate
 node key.NodePublic
}

func newControlHarness(t *testing.T) *controlHarness {
 t.Helper()
 repo,err := newStateRepository(t.TempDir()); if err != nil { t.Fatal(err) }
 listener,keys,err := repo.initializeListener(); if err != nil { t.Fatal(err) }
 store := newMapStore(mapSnapshot{ApprovalState:ApprovalApproved,AccountLabel:"synthetic",Self:cloudDevice{DeviceID:"self",NodeID:1,IP4:"100.64.0.1",ApprovalState:ApprovalApproved}})
 // DERP advertisement only: the client does not send packets in this control-plane test.
 control := newControlServer(repo,nil,store,&derpBridge{listener:listener},keys,Config{})
 done := control.serve(listener)
 t.Cleanup(func(){ ctx,cancel := context.WithTimeout(context.Background(),time.Second); defer cancel(); if err := control.shutdown(ctx,done); err != nil { t.Errorf("shutdown: %v",err) } })
 baseURL := "http://"+listener.Addr().String()
 ctx,cancel := context.WithTimeout(t.Context(),3*time.Second); defer cancel()
 req,err := http.NewRequestWithContext(ctx,http.MethodGet,baseURL+"/key",nil); if err != nil { t.Fatal(err) }
 res,err := http.DefaultClient.Do(req); if err != nil { t.Fatal(err) }; defer res.Body.Close()
 var advertised tailcfg.OverTLSPublicKeyResponse
 if err := json.NewDecoder(res.Body).Decode(&advertised); err != nil { t.Fatal(err) }
 if advertised.PublicKey != keys.MachinePublic { t.Fatal("/key returned wrong control key") }
 host,port,err := net.SplitHostPort(listener.Addr().String()); if err != nil { t.Fatal(err) }
 machine := key.NewMachine()
 dialer := &controlhttp.Dialer{Hostname:host,HTTPPort:port,HTTPSPort:controlhttp.NoPort,MachineKey:machine,ControlKey:advertised.PublicKey,ProtocolVersion:1}
 secure,err := dialer.Dial(ctx); if err != nil { t.Fatalf("real Tailscale POST /ts2021 upgrade: %v",err) }
 t.Cleanup(func(){ _ = secure.Close() })
 cc,err := (&http2.Transport{}).NewClientConn(secure); if err != nil { t.Fatal(err) }
 t.Cleanup(func(){ _ = cc.Close() })
 return &controlHarness{control:control,http2:cc,baseURL:baseURL,machine:machine,node:key.NewNode().Public()}
}

func (h *controlHarness) post(t *testing.T, path string, input any) *http.Response {
 t.Helper()
 body,err := json.Marshal(input); if err != nil { t.Fatal(err) }
 ctx,cancel := context.WithTimeout(t.Context(),3*time.Second)
 t.Cleanup(cancel)
 req,err := http.NewRequestWithContext(ctx,http.MethodPost,h.baseURL+path,bytes.NewReader(body)); if err != nil { t.Fatal(err) }
 response,err := h.http2.RoundTrip(req); if err != nil { t.Fatal(err) }
 t.Cleanup(func(){ _ = response.Body.Close() })
 if response.StatusCode != http.StatusOK { data,_ := io.ReadAll(response.Body); t.Fatalf("%s: %s: %s",path,response.Status,data) }
 return response
}

func (h *controlHarness) register(t *testing.T) {
 t.Helper()
 response := h.post(t,"/machine/register",tailcfg.RegisterRequest{NodeKey:h.node,Hostinfo:&tailcfg.Hostinfo{Hostname:"Synthetic Desktop"}})
 var registered tailcfg.RegisterResponse
 if err := json.NewDecoder(response.Body).Decode(&registered); err != nil { t.Fatal(err) }
 if !registered.MachineAuthorized || registered.User.ID != 1 { t.Fatalf("registration = %#v",registered) }
}

func readMapFrame(t *testing.T, reader io.Reader, compressed bool) (tailcfg.MapResponse,map[string]json.RawMessage) {
 t.Helper()
 var header [4]byte
 if _,err := io.ReadFull(reader,header[:]); err != nil { t.Fatal(err) }
 size := binary.LittleEndian.Uint32(header[:])
 if size == 0 || size > 4<<20 { t.Fatalf("invalid little-endian frame length %d",size) }
 payload := make([]byte,int(size))
 if _,err := io.ReadFull(reader,payload); err != nil { t.Fatal(err) }
 if compressed { decoded,err := zstdframe.AppendDecode(nil,payload); if err != nil { t.Fatalf("zstd frame: %v",err) }; payload = decoded }
 var response tailcfg.MapResponse
 if err := json.Unmarshal(payload,&response); err != nil { t.Fatal(err) }
 var fields map[string]json.RawMessage
 if err := json.Unmarshal(payload,&fields); err != nil { t.Fatal(err) }
 return response,fields
}

// Story: Jonathon's built-in Tailscale client registers and receives live approved peer updates through /ts2021.
// Asked: 2027-01-01 · Source: epic brief, story 2.
// Catches: HTTP 426 on real POST Noise upgrade, broken HTTP/2 register/map, wrong frame encoding or stale ACLs.
// One loopback listener is necessary: a handler-only test cannot verify the Noise upgrade and HTTP/2 stream.
func TestRealTailscaleRegisterAndCompressedMapStream(t *testing.T) {
 h := newControlHarness(t)
 h.register(t)
 peer := cloudDevice{DeviceID:"peer",NodeID:2,NodePubKey:key.NewNode().Public(),MachinePubKey:key.NewMachine().Public(),DiscoPubKey:key.NewDisco().Public(),DeviceName:"Peer",IP4:"100.64.0.2",ApprovalState:ApprovalApproved}
 snapshot := h.control.store.snapshot(); snapshot.Peers = []cloudDevice{peer}; h.control.store.replace(snapshot)
 response := h.post(t,"/machine/map",tailcfg.MapRequest{NodeKey:h.node,ReadOnly:true,Stream:true,Compress:"zstd"})
 initial,_ := readMapFrame(t,response.Body,true)
 if initial.Node == nil || initial.Node.User != 1 || initial.Node.HomeDERP != 900 || !initial.Node.Hostinfo.Valid() || initial.Node.Hostinfo.Hostname() != "Synthetic Desktop" || initial.Node.Key != h.node || initial.Node.Machine != h.machine.Public() || len(initial.Node.Addresses) != 1 { t.Fatalf("initial self = %#v",initial.Node) }
 if len(initial.Peers) != 1 || initial.Peers[0].Key != peer.NodePubKey || len(initial.PacketFilter) == 0 { t.Fatalf("initial peers/filter = %#v / %#v",initial.Peers,initial.PacketFilter) }
 snapshot = h.control.store.snapshot(); snapshot.Peers[0].IP4 = "100.64.0.3"; h.control.store.replace(snapshot)
 changed,fields := readMapFrame(t,response.Body,true)
 if len(changed.PeersChanged) != 1 || changed.PeersChanged[0].Addresses[0].Addr().String() != "100.64.0.3" || len(changed.PacketFilter) == 0 || fields["PacketFilter"] == nil { t.Fatalf("missing peer/filter delta: %#v",changed) }
 snapshot = h.control.store.snapshot(); snapshot.Peers = nil; h.control.store.replace(snapshot)
 removed,fields := readMapFrame(t,response.Body,true)
 if !reflect.DeepEqual(removed.PeersRemoved,[]tailcfg.NodeID{2}) || string(fields["PacketFilter"]) != "[]" { t.Fatalf("last-peer removal = %#v, filter %s",removed,fields["PacketFilter"]) }
 snapshot = h.control.store.snapshot(); snapshot.ApprovalState = ApprovalRevoked; h.control.store.replace(snapshot)
 revoked,fields := readMapFrame(t,response.Body,true)
 if revoked.Node == nil || revoked.Node.MachineAuthorized || string(fields["PacketFilter"]) != "[]" { t.Fatalf("revocation failed to clear ACL: %#v / %s",revoked,fields["PacketFilter"]) }
}

// Story: Jonathon's client can consume keepalive frames without losing map stream framing.
// Asked: 2027-01-01 · Source: epic brief, story 2.
// Catches: incorrect length/compression framing of keepalives; tests writer directly to avoid a 60-second timer.
func TestMapKeepaliveFrames(t *testing.T) {
 for _, compress := range []string{"","zstd"} { t.Run(compress,func(t *testing.T){
  recorder := httptest.NewRecorder()
  writer := newMapFrameWriter(recorder,compress)
  for range 2 { if err := writer.write(&tailcfg.MapResponse{KeepAlive:true}); err != nil { t.Fatal(err) } }
  for range 2 { frame,_ := readMapFrame(t,recorder.Body,compress == "zstd"); if !frame.KeepAlive { t.Fatal("keepalive lost") } }
  if recorder.Body.Len() != 0 { t.Fatal("unconsumed frame bytes") }
 }) }
}

// Story: Jonathon's pending registration survives read-only and incomplete discovery map requests.
// Asked: 2027-01-01 · Source: epic brief, story 2.
// Catches: replacing pending registration or queuing endpoint writes from read-only/zero-DiscoKey map requests.
func TestMapDiscoveryDoesNotQueueRegistrationOrEndpoints(t *testing.T) {
 h := newControlHarness(t); h.register(t)
 cloud := testCloudClient(t,func(r *http.Request)(*http.Response,error){ return jsonCloudResponse(r,`{}`),nil })
 h.control.cloud = cloud
 pending := &localMapRequest{Machine:h.machine.Public(),NodeKey:h.node,DiscoKey:key.NewDisco().Public(),Endpoints:[]netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1234")}}
 h.control.registrationMu.Lock(); h.control.latestMapRequest = pending; h.control.registrationMu.Unlock()
 for _, request := range []tailcfg.MapRequest{
  {NodeKey:h.node,ReadOnly:true,DiscoKey:key.NewDisco().Public(),Endpoints:[]netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:4321")}},
  {NodeKey:h.node,Endpoints:[]netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:5678")}},
 } {
  response := h.post(t,"/machine/map",request); readMapFrame(t,response.Body,false); _ = response.Body.Close()
  h.control.registrationMu.Lock(); got := h.control.latestMapRequest; h.control.registrationMu.Unlock()
  if got != pending { t.Fatal("discovery replaced pending registration") }
  cloud.endpointMu.Lock(); generation := cloud.endpointGeneration; cloud.endpointMu.Unlock()
  if generation != 0 { t.Errorf("ReadOnly=%v zeroDisco=%v queued endpoint generation %d",request.ReadOnly,request.DiscoKey.IsZero(),generation) }
  select { case <-h.control.registrationWake: t.Error("discovery queued registration"); default: }
 }
}

// Story: Jonathon's control endpoint rejects unsupported requests rather than accepting a broken session.
// Asked: 2027-01-01 · Source: epic brief, story 2.
// Catches: accepting non-upgrade or wrong-method /ts2021 requests.
func TestTS2021RejectsUnsupportedRequests(t *testing.T) {
 control := newControlServer(nil,nil,nil,nil,tailcfgKeyState{},Config{})
 for _, method := range []string{http.MethodGet,http.MethodPost,http.MethodPut} {
  recorder := httptest.NewRecorder(); request := httptest.NewRequest(method,"/ts2021",nil)
  control.handleUpgrade(recorder,request)
  want := http.StatusUpgradeRequired; if method == http.MethodPut { want = http.StatusMethodNotAllowed }
  if recorder.Code != want { t.Fatalf("%s status %d, want %d",method,recorder.Code,want) }
 }
}
