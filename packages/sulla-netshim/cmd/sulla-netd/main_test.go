//go:build !ios

// SPDX-License-Identifier: GPL-2.0-or-later

package main

import (
 "encoding/base64"
 "encoding/json"
 "io"
 "net"
 "path/filepath"
 "testing"
 "time"
 "errors"
)

func proofServer(t *testing.T, response string) (*proofSocketClient, <-chan proofRequest) {
 t.Helper()
 path := filepath.Join(t.TempDir(), "p.sock")
 listener, err := net.Listen("unix", path)
 if err != nil { t.Fatal(err) }
 t.Cleanup(func(){ _ = listener.Close() })
 requests := make(chan proofRequest, 1)
 done := make(chan struct{})
 go func(){
  defer close(done)
  conn, err := listener.Accept(); if err != nil { return }; defer conn.Close()
  var request proofRequest
  if json.NewDecoder(conn).Decode(&request) != nil { return }
  requests <- request
  _, _ = io.WriteString(conn, response)
 }()
 t.Cleanup(func(){ _ = listener.Close(); <-done })
 return &proofSocketClient{path:path}, requests
}

// Story: Jonathon can sign Cloud requests through Desktop proof.sock and leave Waiting for Sulla Cloud.
// Asked: 2027-01-01 · Source: netd proof.sock & /ts2021 epic worker brief, story 1.
// Catches: incompatible string/array headers, lost proof request bytes, or missing canonical required headers.
// A real Unix socket is necessary to protect the Desktop/netd IPC boundary.
func TestProofSocketHeaderRoundTrip(t *testing.T) {
 for _, headers := range []string{
  `{"x-sulla-device-id":" device ","X-SULLA-TIMESTAMP":" 123 ","X-Sulla-Device-Signature":" signature "}`,
  `{"x-sulla-device-id":["device"],"X-SULLA-TIMESTAMP":["123"],"X-Sulla-Device-Signature":["signature"]}`,
 } { t.Run(headers, func(t *testing.T){
  client, requests := proofServer(t, `{"headers":`+headers+`}`)
  got, err := client.sign("POST", "/net/v1/devices/register", []byte("body\x00"))
  if err != nil { t.Fatal(err) }
  for name, want := range map[string]string{"X-Sulla-Device-Id":"device", "X-Sulla-Timestamp":"123", "X-Sulla-Device-Signature":"signature"} {
   if got.Get(name) != want { t.Errorf("%s = %q, want %q", name, got.Get(name), want) }
  }
  request := <-requests
  if request.Method != "POST" || request.Path != "/net/v1/devices/register" || request.BodyBase64 != base64.StdEncoding.EncodeToString([]byte("body\x00")) { t.Fatalf("incorrect proof request: %#v", request) }
 }) }
}

// Story: Jonathon never sends unsigned Cloud requests after a malformed proof response.
// Asked: 2027-01-01 · Source: epic brief, story 1.
// Catches: accepting empty, missing, null, non-object or invalid proof header values.
func TestProofSocketRejectsMalformedHeaders(t *testing.T) {
 for _, response := range []string{
  `{}`, `{"headers":null}`, `{"headers":{}}`, `{"headers":[]}`, `{"headers":"bad"}`,
  `{"headers":{"X-Sulla-Device-Id":"device"}}`, `{"headers":{"x":null}}`, `{"headers":{"x":42}}`,
  `{"headers":{"x":[]}}`, `{"headers":{"x":[" "]}}`, `{"headers":{"x":[42]}}`, `{"headers":{"x":" "}}`, `{"headers":{" ":"bad"}}`,
 } { t.Run(response,func(t *testing.T){
  client, _ := proofServer(t,response)
  if headers, err := client.sign("GET","/net/v1/devices",nil); err == nil || headers != nil { t.Fatalf("accepted malformed proof: %v %v",headers,err) }
 }) }
}

// Story: Jonathon receives the proof provider's actionable failure instead of a missing-header error.
// Asked: 2027-01-01 · Source: epic brief, story 1.
// Catches: losing or not trimming the proof server error.
func TestProofSocketPrioritizesProviderError(t *testing.T) {
 client, _ := proofServer(t,`{"headers":{},"error":"  signer unavailable  "}`)
 if _, err := client.sign("GET","/net/v1/devices",nil); err == nil || err.Error() != "signer unavailable" { t.Fatalf("provider error = %v",err) }
}

// Story: Jonathon's networking setup stops waiting when Desktop's proof server stalls.
// Asked: 2027-01-01 · Source: epic brief, story 1.
// Catches: a dial-only timeout that leaves proof response reads blocked forever.
// No deadline injection exists: this single parallel socket test must exercise the real 10-second deadline.
func TestProofSocketStalledServerDeadline(t *testing.T) {
 t.Parallel()
 path := filepath.Join(t.TempDir(),"stall.sock")
 listener,err := net.Listen("unix",path); if err != nil { t.Fatal(err) }
 defer listener.Close()
 serverDone := make(chan struct{})
 go func(){
  defer close(serverDone)
  conn,err := listener.Accept(); if err != nil { return }; defer conn.Close()
  // Never write a response; EOF proves that sign closed the stalled connection.
  _,_ = io.Copy(io.Discard,conn)
 }()
 result := make(chan error,1)
 started := time.Now()
 go func(){ _,err := (&proofSocketClient{path:path}).sign("GET","/net/v1/devices",nil); result <- err }()
 select {
 case err := <-result:
  var networkError net.Error
  if !errors.As(err,&networkError) || !networkError.Timeout() { t.Fatalf("stalled socket error = %v, want timeout",err) }
  if time.Since(started) < 9*time.Second { t.Fatal("deadline fired before configured proof timeout") }
 case <-time.After(12*time.Second):
  t.Fatal("proof read exceeded its 10-second deadline")
 }
 select { case <-serverDone: case <-time.After(time.Second): t.Fatal("timed-out proof connection was not closed") }
}
