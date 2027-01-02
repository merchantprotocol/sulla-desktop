//go:build !ios

// SPDX-License-Identifier: GPL-2.0-or-later

package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	netshim "github.com/praxeic/sulla-desktop/packages/sulla-netshim"
)

type proofSocketClient struct {
	path   string
	dialer net.Dialer
}

type proofRequest struct {
	Method     string `json:"method"`
	Path       string `json:"path"`
	BodyBase64 string `json:"bodyBase64"`
}

type proofHeaders struct {
	values http.Header
}

func (h *proofHeaders) UnmarshalJSON(data []byte) error {
	if h == nil {
		return errors.New("proof headers receiver is nil")
	}
	h.values = nil
	object := strings.TrimSpace(string(data))
	if len(object) == 0 || object[0] != '{' {
		return errors.New("proof headers must be a JSON object")
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("decode proof headers: %w", err)
	}
	if raw == nil {
		return errors.New("proof headers must be a JSON object")
	}

	values := make(http.Header)
	for name, encoded := range raw {
		name = strings.TrimSpace(name)
		if name == "" {
			return errors.New("proof header name must not be empty")
		}
		valueJSON := strings.TrimSpace(string(encoded))
		if len(valueJSON) == 0 {
			return fmt.Errorf("proof header %q has no value", name)
		}

		var decoded []string
		switch valueJSON[0] {
		case '"':
			var value string
			if err := json.Unmarshal(encoded, &value); err != nil {
				return fmt.Errorf("decode proof header %q: %w", name, err)
			}
			decoded = []string{value}
		case '[':
			if err := json.Unmarshal(encoded, &decoded); err != nil {
				return fmt.Errorf("proof header %q must be a string or array of strings: %w", name, err)
			}
		default:
			return fmt.Errorf("proof header %q must be a string or array of strings", name)
		}
		if len(decoded) == 0 {
			return fmt.Errorf("proof header %q must contain at least one value", name)
		}
		for _, value := range decoded {
			value = strings.TrimSpace(value)
			if value == "" {
				return fmt.Errorf("proof header %q must not be empty", name)
			}
			values.Add(name, value)
		}
	}
	h.values = values
	return nil
}

func (h *proofHeaders) Header() http.Header {
	if h == nil {
		return nil
	}
	return h.values
}

func (h *proofHeaders) ValidateRequired() error {
	if h == nil || len(h.values) == 0 {
		return errors.New("proof provider returned no headers")
	}
	for _, name := range []string{"X-Sulla-Device-Id", "X-Sulla-Timestamp", "X-Sulla-Device-Signature"} {
		if strings.TrimSpace(h.values.Get(name)) == "" {
			return fmt.Errorf("proof provider returned no required header %q", name)
		}
	}
	return nil
}

type proofResponse struct {
	Headers *proofHeaders `json:"headers"`
	Error   string        `json:"error,omitempty"`
}

func (c *proofSocketClient) sign(method, path string, body []byte) (http.Header, error) {
	if c.path == "" {
		return nil, errors.New("proof IPC socket is not configured")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := c.dialer.DialContext(ctx, "unix", c.path)
	if err != nil {
		return nil, fmt.Errorf("connect proof IPC socket: %w", err)
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	}
	defer conn.Close()
	request := proofRequest{Method: method, Path: path, BodyBase64: base64.StdEncoding.EncodeToString(body)}
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return nil, fmt.Errorf("send proof request: %w", err)
	}
	var response proofResponse
	if err := json.NewDecoder(io.LimitReader(conn, 64<<10)).Decode(&response); err != nil {
		return nil, fmt.Errorf("read proof response: %w", err)
	}
	if message := strings.TrimSpace(response.Error); message != "" {
		return nil, errors.New(message)
	}
	if err := response.Headers.ValidateRequired(); err != nil {
		return nil, err
	}
	return response.Headers.Header(), nil
}

type controlRequest struct {
	Method      string `json:"method"`
	DeviceID    string `json:"deviceId,omitempty"`
	AccessToken string `json:"accessToken,omitempty"`
}

type controlResponse struct {
	OK      bool   `json:"ok"`
	State   any    `json:"state,omitempty"`
	Devices any    `json:"devices,omitempty"`
	Error   string `json:"error,omitempty"`
}

type controlSocketServer struct {
	shim      *netshim.Shim
	path      string
	proofPath string
	listener  net.Listener
	closed    chan struct{}
	stop      chan struct{}
}

func newControlSocketServer(shim *netshim.Shim, path, proofPath string) (*controlSocketServer, error) {
	if path == "" {
		return nil, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create IPC socket directory: %w", err)
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, fmt.Errorf("listen on IPC socket: %w", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		listener.Close()
		return nil, fmt.Errorf("protect IPC socket: %w", err)
	}
	return &controlSocketServer{shim: shim, path: path, proofPath: proofPath, listener: listener, closed: make(chan struct{}), stop: make(chan struct{}, 1)}, nil
}

func (s *controlSocketServer) serve() {
	defer close(s.closed)
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		go s.handle(conn)
	}
}

func (s *controlSocketServer) handle(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	var request controlRequest
	if err := json.NewDecoder(io.LimitReader(conn, 64<<10)).Decode(&request); err != nil {
		writeControlResponse(conn, controlResponse{Error: "invalid IPC request"})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	response := controlResponse{}
	switch request.Method {
	case "status":
		response.OK, response.State = true, s.shim.State()
	case "update-auth":
		if s.proofPath == "" {
			response.Error = "proof IPC socket is not configured"
			break
		}
		proof := &proofSocketClient{path: s.proofPath}
		if err := s.shim.UpdateAuth(request.AccessToken, request.DeviceID, proof.sign); err != nil {
			response.Error = err.Error()
		} else {
			response.OK = true
		}
	case "approve-device":
		response.Error = errString(s.shim.ApproveDevice(ctx, request.DeviceID))
		response.OK = response.Error == ""
	case "deny-device":
		response.Error = errString(s.shim.DenyDevice(ctx, request.DeviceID))
		response.OK = response.Error == ""
	case "revoke-device":
		response.Error = errString(s.shim.RevokeDevice(ctx, request.DeviceID))
		response.OK = response.Error == ""
	case "list-devices":
		devices, err := s.shim.ListDevices(ctx)
		response.OK, response.Error, response.Devices = err == nil, errString(err), devices
	case "stop":
		response.OK = true
		select {
		case s.stop <- struct{}{}:
		default:
		}
	default:
		response.Error = "unknown IPC method"
	}
	writeControlResponse(conn, response)
}

func (s *controlSocketServer) close() {
	_ = s.listener.Close()
	<-s.closed
	if info, err := os.Lstat(s.path); err == nil && info.Mode()&os.ModeSocket != 0 {
		_ = os.Remove(s.path)
	}
}

func writeControlResponse(destination io.Writer, response controlResponse) {
	_ = json.NewEncoder(destination).Encode(response)
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func loadConfig(path string) (netshim.Config, error) {
	var input io.Reader = os.Stdin
	if path != "" {
		file, err := os.Open(path)
		if err != nil {
			return netshim.Config{}, fmt.Errorf("open config: %w", err)
		}
		defer file.Close()
		input = file
	}
	decoder := json.NewDecoder(io.LimitReader(input, 1<<20))
	var cfg netshim.Config
	if err := decoder.Decode(&cfg); err != nil {
		return netshim.Config{}, fmt.Errorf("decode JSON config: %w", err)
	}
	if cfg.ProofSocketPath != "" {
		proof := &proofSocketClient{path: cfg.ProofSocketPath}
		cfg.Proof = proof.sign
	}
	return cfg, nil
}

func run() error {
	configPath := flag.String("config", "", "JSON config path; if omitted, read config from stdin")
	flag.Parse()
	cfg, err := loadConfig(*configPath)
	if err != nil {
		return err
	}
	shim, err := netshim.Start(cfg)
	if err != nil {
		return err
	}
	defer shim.Stop()
	socket, err := newControlSocketServer(shim, cfg.SocketPath, cfg.ProofSocketPath)
	if err != nil {
		return err
	}
	if socket != nil {
		go socket.serve()
		defer socket.close()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if socket == nil {
		<-ctx.Done()
		return nil
	}
	select {
	case <-ctx.Done():
	case <-socket.stop:
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		if strings.Contains(err.Error(), "accessToken") {
			fmt.Fprintln(os.Stderr, "sulla-netd: invalid configuration")
		} else {
			fmt.Fprintln(os.Stderr, "sulla-netd:", err)
		}
		os.Exit(1)
	}
}
