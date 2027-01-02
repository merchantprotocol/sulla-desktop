// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
 "context"
 "encoding/json"
 "fmt"
 "io"
 "net/http"
 "net/netip"
 "reflect"
 "strings"
 "testing"

 "tailscale.com/types/key"
)

type cloudTestTransport func(*http.Request)(*http.Response,error)
func (f cloudTestTransport) RoundTrip(r *http.Request)(*http.Response,error) { return f(r) }

func jsonCloudResponse(request *http.Request, body string) *http.Response {
 return &http.Response{StatusCode:http.StatusOK,Header:make(http.Header),Body:io.NopCloser(strings.NewReader(body)),Request:request}
}

func testCloudClient(t *testing.T, transport cloudTestTransport) *cloudClient {
 t.Helper()
 repo,err := newStateRepository(t.TempDir()); if err != nil { t.Fatal(err) }
 client,err := newCloudClient(Config{CloudURL:"https://cloud.sulla.test",HTTPClient:&http.Client{Transport:transport}},newMapStore(mapSnapshot{ApprovalState:ApprovalWaiting}),repo,newNetmapCache(t.TempDir()),nil)
 if err != nil { t.Fatal(err) }
 client.credentials = cloudCredentials{token:"synthetic-token",deviceID:"self",proof:testDeviceProof}
 t.Cleanup(client.close)
 return client
}

// Story: Jonathon sees Cloud device names, types and assigned addresses in the approval UI.
// Asked: 2027-01-01 · Source: epic brief, story 3.
// Catches: dropping current DTO fields, selecting legacy fields over current values, or losing supported fallbacks.
func TestCloudListDevicesWireMapping(t *testing.T) {
 client := testCloudClient(t,func(request *http.Request)(*http.Response,error){
  if request.Method != http.MethodGet || request.URL.Path != "/net/v1/devices" { t.Errorf("unexpected request: %s %s",request.Method,request.URL.Path) }
  return jsonCloudResponse(request,`{"devices":[{"deviceId":"current","nodeId":1,"deviceName":"Desktop","name":"wrong","deviceType":"mac","type":"wrong","assignedIp4":"100.64.0.1","ip4":"100.64.0.99","approvalState":"approved"},{"deviceId":"legacy","nodeId":2,"name":"Phone","type":"ios","ip4":"100.64.0.2","approvalState":"pending"}]}`),nil
 })
 devices,err := client.listDevices(t.Context()); if err != nil { t.Fatal(err) }
 want := []Device{{DeviceID:"current",NodeID:1,Name:"Desktop",Type:"mac",IP4:"100.64.0.1",State:ApprovalApproved},{DeviceID:"legacy",NodeID:2,Name:"Phone",Type:"ios",IP4:"100.64.0.2",State:ApprovalPending}}
 if !reflect.DeepEqual(devices,want) { t.Fatalf("devices = %#v, want %#v",devices,want) }
}

// Story: Jonathon's registration advertises at most 32 unique endpoints and always sends a JSON array.
// Asked: 2027-01-01 · Source: epic brief, story 3.
// Catches: duplicate/invalid endpoints, exceeding Cloud limits or sending null for an empty registration.
func TestRegistrationEndpointWireBounds(t *testing.T) {
 for _, empty := range []bool{false,true} { t.Run(fmt.Sprint(empty),func(t *testing.T){
  var sent struct{ Endpoints json.RawMessage `json:"endpoints"` }
  client := testCloudClient(t,func(request *http.Request)(*http.Response,error){
   if request.Method != http.MethodPost || request.URL.Path != cloudRegisterPath { t.Errorf("unexpected registration request") }
   if err := json.NewDecoder(request.Body).Decode(&sent); err != nil { return nil,err }
   return jsonCloudResponse(request,`{"deviceId":"self","nodeId":1,"nodeLabel":"desktop","acctLabel":"synthetic","approvalState":"approved","assignedIp4":"100.64.0.1"}`),nil
  })
  endpoints := []netip.AddrPort{}
  if !empty { endpoints = append(endpoints,netip.AddrPort{}); for i:=1;i<=40;i++ { endpoint := netip.MustParseAddrPort(fmt.Sprintf("127.0.0.1:%d",i)); endpoints = append(endpoints,endpoint,endpoint) } }
  request := localMapRequest{Machine:key.NewMachine().Public(),NodeKey:key.NewNode().Public(),DiscoKey:key.NewDisco().Public(),Endpoints:endpoints}
  control := newControlServer(client.repo,client,client.store,nil,tailcfgKeyState{},Config{})
  control.authReady = true; control.authGeneration = 1; control.latestMapRequest = &request
  if err := control.registerWithCloud(t.Context(),1,"self",request); err != nil { t.Fatal(err) }
  if string(sent.Endpoints) == "null" || len(sent.Endpoints) == 0 { t.Fatal("registration endpoints missing/null") }
  var got []netip.AddrPort
  if err := json.Unmarshal(sent.Endpoints,&got); err != nil { t.Fatal(err) }
  want := 32; if empty { want = 0 }
  if len(got) != want { t.Fatalf("endpoint count %d, want %d",len(got),want) }
  seen := map[netip.AddrPort]bool{}
  for _, endpoint := range got { if !endpoint.IsValid() || seen[endpoint] { t.Fatalf("invalid/duplicate endpoint %v",endpoint) }; seen[endpoint] = true }
 }) }
}

// Story: Jonathon can clear published endpoints rather than leaving stale routes in Cloud.
// Asked: 2027-01-01 · Source: epic brief, story 3.
// Catches: encoding an empty endpoints PUT as null instead of [].
func TestCloudEmptyEndpointsPUTUsesArray(t *testing.T) {
 var body map[string]json.RawMessage
 client := testCloudClient(t,func(request *http.Request)(*http.Response,error){
  if request.Method != http.MethodPut || request.URL.Path != "/net/v1/devices/self/endpoints" { t.Errorf("unexpected endpoint request: %s %s",request.Method,request.URL.Path) }
  if err := json.NewDecoder(request.Body).Decode(&body); err != nil { return nil,err }
  return jsonCloudResponse(request,`{}`),nil
 })
 // An already registered endpoint is cleared; drive the flush synchronously instead of waiting 30 seconds.
 client.desiredEndpoints = []string{"127.0.0.1:1234"}
 generation := client.queueEndpoints(nil)
 client.flushEndpoints(generation)
 if string(body["endpoints"]) != "[]" { t.Fatalf("endpoints body = %s",body["endpoints"]) }
}

// Story: Jonathon keeps his device identity, keys and address when a WebSocket snapshot updates account metadata.
// Asked: 2027-01-01 · Source: epic brief, story 3.
// Catches: dropping Self metadata in current wire snapshots or partial follow-up snapshots.
func TestCloudStreamSnapshotPreservesSelfMetadata(t *testing.T) {
 client := testCloudClient(t,func(request *http.Request)(*http.Response,error){ return nil,fmt.Errorf("unexpected HTTP request") })
 self := cloudDevice{DeviceID:"self",NodeID:7,NodeLabel:"desktop",NodePubKey:key.NewNode().Public(),MachinePubKey:key.NewMachine().Public(),DiscoPubKey:key.NewDisco().Public(),DeviceName:"Desktop",DeviceType:"mac",Endpoints:[]netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1234")},ApprovalState:ApprovalApproved}
 wire,err := json.Marshal(map[string]any{"type":"snapshot","revision":1,"self":map[string]any{"deviceId":self.DeviceID,"nodeId":self.NodeID,"nodeLabel":self.NodeLabel,"nodePubKey":self.NodePubKey,"machinePubKey":self.MachinePubKey,"discoPubKey":self.DiscoPubKey,"deviceName":self.DeviceName,"deviceType":self.DeviceType,"endpoints":self.Endpoints,"approvalState":self.ApprovalState,"assignedIp4":"100.64.0.7","acctLabel":"synthetic","dnsName":"desktop.synthetic.n.sulladesktop.com","userLogin":"synthetic@sulla"}})
 if err != nil { t.Fatal(err) }
 var message cloudStreamMessage
 if err := json.Unmarshal(wire,&message); err != nil { t.Fatal(err) }
 if err := client.applyStreamMessage(message); err != nil { t.Fatal(err) }
 self.IP4 = "100.64.0.7"
 snapshot := client.store.snapshot()
 if !reflect.DeepEqual(snapshot.Self,self) || snapshot.AccountLabel != "synthetic" || snapshot.UserLogin != "synthetic@sulla" || snapshot.CertDomain != "desktop.synthetic.n.sulladesktop.com" { t.Fatalf("snapshot lost metadata: %#v",snapshot) }
 message = cloudStreamMessage{}
 if err := json.Unmarshal([]byte(`{"type":"snapshot","revision":2,"self":{"acctLabel":"updated"}}`),&message); err != nil { t.Fatal(err) }
 if err := client.applyStreamMessage(message); err != nil { t.Fatal(err) }
 snapshot = client.store.snapshot()
 if !reflect.DeepEqual(snapshot.Self,self) || snapshot.AccountLabel != "updated" { t.Fatalf("partial snapshot lost self: %#v",snapshot) }
}

// Story: Jonathon can issue certificates using an owned base domain rather than an ACME-prefixed record name.
// Asked: 2027-01-01 · Source: epic brief, story 3.
// Catches: forwarding _acme-challenge, whitespace or trailing-dot syntax to Cloud domain ownership validation.
func TestCloudDNSChallengeUsesBaseDomain(t *testing.T) {
 for _, name := range []string{"desktop.synthetic.n.sulladesktop.com"," _acme-challenge.desktop.synthetic.n.sulladesktop.com. \t"} { t.Run(name,func(t *testing.T){
  var sent map[string]string
  client := testCloudClient(t,func(request *http.Request)(*http.Response,error){
   if request.Method != http.MethodPost || request.URL.Path != "/net/v1/dns-challenge" { t.Errorf("unexpected DNS request") }
   if err := json.NewDecoder(request.Body).Decode(&sent); err != nil { return nil,err }
   return jsonCloudResponse(request,`{}`),nil
  })
  if err := client.setDNSChallenge(context.Background(),name,"synthetic-challenge"); err != nil { t.Fatal(err) }
  if sent["recordName"] != "desktop.synthetic.n.sulladesktop.com" || sent["value"] != "synthetic-challenge" { t.Fatalf("DNS wire body = %#v",sent) }
 }) }
}
