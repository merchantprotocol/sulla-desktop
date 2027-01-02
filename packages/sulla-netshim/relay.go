// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math/rand"
	"sync"
	"time"

	"github.com/coder/websocket"
	"go4.org/mem"
	"tailscale.com/types/key"
)

const (
	relayPath       = "/net/v1/relay"
	relayVersion    = 1
	relayBatchLimit = 64 << 10
	relayFlushAfter = 10 * time.Millisecond
)

type relayPacket struct {
	peer    key.NodePublic
	payload []byte
}

type relayReadResult struct {
	typeOf websocket.MessageType
	data   []byte
	err    error
}

type cloudRelay struct {
	cloud  *cloudClient
	bridge *derpBridge
	logf   func(string, ...any)
	out    chan relayPacket

	authMu sync.Mutex
	mu     sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
	conn   *websocket.Conn
	closed bool
}

func newCloudRelay(cloud *cloudClient, bridge *derpBridge, logf func(string, ...any)) *cloudRelay {
	return &cloudRelay{cloud: cloud, bridge: bridge, logf: logf, out: make(chan relayPacket, 2048)}
}

func (r *cloudRelay) setAuth() error {
	if _, err := r.cloud.credentialsSnapshot(); err != nil {
		return err
	}
	r.authMu.Lock()
	defer r.authMu.Unlock()
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return errors.New("Cloud relay is stopped")
	}
	oldCancel, oldDone := r.cancel, r.done
	if oldCancel != nil {
		oldCancel()
	}
	if r.conn != nil {
		_ = r.conn.Close(websocket.StatusNormalClosure, "auth updated")
		r.conn = nil
	}
	r.mu.Unlock()
	if oldDone != nil {
		<-oldDone
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return errors.New("Cloud relay is stopped")
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	r.cancel, r.done = cancel, done
	r.mu.Unlock()
	go func() {
		defer close(done)
		r.run(ctx)
	}()
	return nil
}

func (r *cloudRelay) SendPacket(peer key.NodePublic, payload []byte) error {
	if peer.IsZero() || len(payload) == 0 || len(payload)+37 > relayBatchLimit || len(payload) > 32<<10 {
		return errors.New("DERP packet is outside Cloud relay frame limits")
	}
	packet := relayPacket{peer: peer, payload: append([]byte(nil), payload...)}
	r.mu.Lock()
	closed := r.closed
	r.mu.Unlock()
	if closed {
		return errors.New("Cloud relay is stopped")
	}
	select {
	case r.out <- packet:
		return nil
	default:
		return errors.New("Cloud relay packet queue is full")
	}
}

func (r *cloudRelay) run(ctx context.Context) {
	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	attempt := 0
	for ctx.Err() == nil {
		startedAt := time.Now()
		approvedBefore := r.cloud.store.snapshot().ApprovalState == ApprovalApproved
		if err := r.streamOnce(ctx); err != nil && ctx.Err() == nil && r.logf != nil {
			r.logf("sulla-netshim: Cloud relay disconnected: %v", err)
		}
		if time.Since(startedAt) >= 30*time.Second {
			attempt = 0
		}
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
		retry, approved := r.waitForRetry(ctx, delay, approvedBefore)
		if !retry {
			return
		}
		if approved {
			attempt = 0
		} else {
			attempt++
		}
	}
}

func (r *cloudRelay) waitForRetry(ctx context.Context, delay time.Duration, approvedBefore bool) (bool, bool) {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		watch := r.cloud.store.watch()
		snapshot, _ := r.cloud.store.snapshotWithVersion()
		if !approvedBefore && snapshot.ApprovalState == ApprovalApproved {
			return true, true
		}
		select {
		case <-ctx.Done():
			return false, false
		case <-watch:
		case <-timer.C:
			return true, false
		}
	}
}

func (r *cloudRelay) streamOnce(ctx context.Context) error {
	requestURL, headers, err := r.cloud.websocketRequest(relayPath)
	if err != nil {
		return err
	}
	conn, _, err := websocket.Dial(ctx, requestURL, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return fmt.Errorf("connect Cloud relay: %w", err)
	}
	r.mu.Lock()
	if r.closed || ctx.Err() != nil {
		r.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "relay cancelled")
		return context.Canceled
	}
	r.conn = conn
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		if r.conn == conn {
			r.conn = nil
		}
		r.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "relay ended")
	}()
	reads := make(chan relayReadResult, 1)
	go func() {
		for {
			typeOf, data, readErr := conn.Read(ctx)
			select {
			case reads <- relayReadResult{typeOf: typeOf, data: data, err: readErr}:
			case <-ctx.Done():
				return
			}
			if readErr != nil {
				return
			}
		}
	}()
	var batch []relayPacket
	batchSize := 3
	var timer *time.Timer
	var timerC <-chan time.Time
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		frame, encodeErr := r.encodeBatch(batch)
		if encodeErr != nil {
			return encodeErr
		}
		if writeErr := conn.Write(ctx, websocket.MessageBinary, frame); writeErr != nil {
			return fmt.Errorf("write Cloud relay packet batch: %w", writeErr)
		}
		batch = nil
		batchSize = 3
		if timer != nil {
			timer.Stop()
			timer = nil
			timerC = nil
		}
		return nil
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case read := <-reads:
			if read.err != nil {
				return read.err
			}
			if read.typeOf != websocket.MessageBinary {
				return errors.New("Cloud relay sent a non-binary packet frame")
			}
			if err := r.decodeBatch(read.data); err != nil {
				return err
			}
		case packet := <-r.out:
			entrySize := 34 + len(packet.payload)
			if batchSize+entrySize > relayBatchLimit {
				if err := flush(); err != nil {
					return err
				}
			}
			batch = append(batch, packet)
			batchSize += entrySize
			if timer == nil {
				timer = time.NewTimer(relayFlushAfter)
				timerC = timer.C
			}
			if batchSize == relayBatchLimit {
				if err := flush(); err != nil {
					return err
				}
			}
		case <-timerC:
			if err := flush(); err != nil {
				return err
			}
		}
	}
}

func (r *cloudRelay) encodeBatch(packets []relayPacket) ([]byte, error) {
	if len(packets) == 0 || len(packets) > 65535 {
		return nil, errors.New("Cloud relay batch has an invalid packet count")
	}
	frame := make([]byte, 3, relayBatchLimit)
	frame[0] = relayVersion
	binary.BigEndian.PutUint16(frame[1:3], uint16(len(packets)))
	for _, packet := range packets {
		if packet.peer.IsZero() || len(packet.payload) == 0 || len(packet.payload) > 32<<10 || len(frame)+34+len(packet.payload) > relayBatchLimit {
			return nil, errors.New("Cloud relay batch exceeds its frame limits")
		}
		frame = packet.peer.AppendTo(frame)
		var length [2]byte
		binary.BigEndian.PutUint16(length[:], uint16(len(packet.payload)))
		frame = append(frame, length[:]...)
		frame = append(frame, packet.payload...)
	}
	return frame, nil
}

func (r *cloudRelay) decodeBatch(frame []byte) error {
	if len(frame) < 3 || len(frame) > relayBatchLimit || frame[0] != relayVersion {
		return errors.New("Cloud relay frame has an invalid version or size")
	}
	count := int(binary.BigEndian.Uint16(frame[1:3]))
	if count > 2048 {
		return errors.New("Cloud relay frame has too many packet entries")
	}
	position := 3
	for i := 0; i < count; i++ {
		if len(frame)-position < 34 {
			return errors.New("Cloud relay frame has a truncated entry header")
		}
		peer := key.NodePublicFromRaw32(mem.B(frame[position : position+32]))
		position += 32
		length := int(binary.BigEndian.Uint16(frame[position : position+2]))
		position += 2
		if length == 0 || length > 32<<10 || length > len(frame)-position {
			return errors.New("Cloud relay frame has an invalid packet length")
		}
		payload := append([]byte(nil), frame[position:position+length]...)
		position += length
		if err := r.bridge.forwardInbound(peer, r.bridge.localNodeKey(), payload); err != nil {
			if r.logf != nil {
				r.logf("sulla-netshim: drop unapproved relay packet: %v", err)
			}
			continue
		}
	}
	if position != len(frame) {
		return errors.New("Cloud relay frame has trailing bytes")
	}
	return nil
}

func (b *derpBridge) localNodeKey() key.NodePublic {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.localKey
}

func (r *cloudRelay) close() {
	r.mu.Lock()
	r.closed = true
	if r.cancel != nil {
		r.cancel()
	}
	if r.conn != nil {
		_ = r.conn.Close(websocket.StatusNormalClosure, "shim stopped")
		r.conn = nil
	}
	done := r.done
	r.mu.Unlock()
	if done != nil {
		<-done
	}
}
