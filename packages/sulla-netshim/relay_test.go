// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
 "bytes"
 "context"
 "encoding/binary"
 "testing"
 "time"

 "tailscale.com/types/key"
)

// Story: Jonathon can relay valid packets without accepting oversized packets or corrupting queued payloads.
// Asked: 2027-01-01 · Source: epic brief, story 4.
// Catches: allowing packets over 32 KiB on send, encode or decode, or retaining caller-owned bytes.
func TestRelayPacketCapAndPayloadOwnership(t *testing.T) {
 relay := newCloudRelay(nil,nil,nil)
 peer := key.NewNode().Public()
 payload := bytes.Repeat([]byte{7},32<<10)
 if err := relay.SendPacket(peer,payload); err != nil { t.Fatal(err) }
 payload[0] = 9
 packet := <-relay.out
 if packet.payload[0] != 7 { t.Fatal("queued packet mutated with caller bytes") }
 if _, err := relay.encodeBatch([]relayPacket{packet}); err != nil { t.Fatal(err) }
 oversized := make([]byte,(32<<10)+1)
 if err := relay.SendPacket(peer,oversized); err == nil { t.Fatal("accepted oversized send") }
 if _, err := relay.encodeBatch([]relayPacket{{peer:peer,payload:oversized}}); err == nil { t.Fatal("encoded oversized packet") }
 frame := []byte{relayVersion,0,1}
 frame = peer.AppendTo(frame)
 var length [2]byte
 binary.BigEndian.PutUint16(length[:],uint16(len(oversized)))
 frame = append(frame,length[:]...); frame = append(frame,oversized...)
 if err := relay.decodeBatch(frame); err == nil { t.Fatal("decoded oversized packet") }
}

// Story: Jonathon's newly approved device resumes relay immediately rather than waiting for retry backoff.
// Asked: 2027-01-01 · Source: epic brief, story 4.
// Catches: lost approval wakeups, including approval before wait begins, and cancellation leaks.
func TestRelayApprovalWakesRetry(t *testing.T) {
 for _, approveFirst := range []bool{false,true} { t.Run(map[bool]string{false:"during-wait",true:"before-wait"}[approveFirst],func(t *testing.T){
  store := newMapStore(mapSnapshot{ApprovalState:ApprovalWaiting})
  relay := newCloudRelay(&cloudClient{store:store},nil,nil)
  ctx,cancel := context.WithTimeout(t.Context(),time.Second); defer cancel()
  result := make(chan [2]bool,1)
  if approveFirst { store.replace(mapSnapshot{ApprovalState:ApprovalApproved}) }
  go func(){ retry,approved := relay.waitForRetry(ctx,time.Hour,false); result <- [2]bool{retry,approved} }()
  if !approveFirst { store.replace(mapSnapshot{ApprovalState:ApprovalApproved}) }
  select { case got := <-result: if got != [2]bool{true,true} { t.Fatalf("retry result = %v",got) }; case <-ctx.Done(): t.Fatal("approval did not wake retry") }
 }) }
}
