// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"net/http"
	"net/netip"
	"time"

	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

const (
	ApprovalPending  = "pending"
	ApprovalApproved = "approved"
	ApprovalDenied   = "denied"
	ApprovalRevoked  = "revoked"
	ApprovalWaiting  = "waiting_for_cloud"
)

// DeviceSessionProof creates the Cloud authentication headers for one exact
// request. Implementations should sign the method, path, body, timestamp, and
// nonce using the caller's existing Sulla device identity.
type DeviceSessionProof func(method, path string, body []byte) (http.Header, error)

// Config configures one local control and DERP shim instance.
type Config struct {
	StateDir        string                           `json:"stateDir"`
	CloudURL        string                           `json:"cloudURL"`
	DeviceName      string                           `json:"deviceName"`
	DeviceType      string                           `json:"deviceType"`
	DeviceID        string                           `json:"deviceId,omitempty"`
	AccessToken     string                           `json:"accessToken,omitempty"`
	SocketPath      string                           `json:"socketPath,omitempty"`
	ProofSocketPath string                           `json:"proofSocketPath,omitempty"`
	MeshKey         string                           `json:"meshKey,omitempty"`
	Proof           DeviceSessionProof               `json:"-"`
	Logf            func(format string, args ...any) `json:"-"`
	HTTPClient      *http.Client                     `json:"-"`
}

// Device is the public, non-secret view returned to Desktop approval UI.
type Device struct {
	DeviceID string `json:"deviceId"`
	NodeID   int64  `json:"nodeId"`
	Name     string `json:"name"`
	Type     string `json:"type"`
	State    string `json:"approvalState"`
	IP4      string `json:"ip4,omitempty"`
}

// StateSnapshot is a point-in-time status view. It deliberately excludes the
// machine private key and all Cloud credentials.
type StateSnapshot struct {
	ControlURL     string    `json:"controlUrl"`
	DERPURL        string    `json:"derpUrl,omitempty"`
	DeviceID       string    `json:"deviceId,omitempty"`
	NodeID         int64     `json:"nodeId,omitempty"`
	NodeLabel      string    `json:"nodeLabel,omitempty"`
	AccountLabel   string    `json:"accountLabel,omitempty"`
	AssignedIP4    string    `json:"assignedIp4,omitempty"`
	ApprovalState  string    `json:"approvalState"`
	CloudReachable bool      `json:"cloudReachable"`
	Revision       int64     `json:"revision"`
	EventSeq       int64     `json:"eventSeq"`
	PeerCount      int       `json:"peerCount"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

type cloudDevice struct {
	DeviceID      string            `json:"deviceId,omitempty"`
	NodeID        int64             `json:"nodeId,omitempty"`
	NodeLabel     string            `json:"nodeLabel,omitempty"`
	NodePubKey    key.NodePublic    `json:"nodePubKey,omitempty"`
	MachinePubKey key.MachinePublic `json:"machinePubKey,omitempty"`
	DiscoPubKey   key.DiscoPublic   `json:"discoPubKey,omitempty"`
	IP4           string            `json:"ip4,omitempty"`
	Endpoints     []netip.AddrPort  `json:"endpoints,omitempty"`
	DeviceName    string            `json:"deviceName,omitempty"`
	DeviceType    string            `json:"deviceType,omitempty"`
	ApprovalState string            `json:"approvalState,omitempty"`
}

type cloudRegistration struct {
	Revision      int64         `json:"revision"`
	DeviceID      string        `json:"deviceId"`
	NodeID        int64         `json:"nodeId"`
	NodeLabel     string        `json:"nodeLabel"`
	AccountLabel  string        `json:"acctLabel"`
	DNSName       string        `json:"dnsName"`
	CertDomain    string        `json:"certDomain"`
	ApprovalState string        `json:"approvalState"`
	AssignedIP4   string        `json:"assignedIp4"`
	UserLogin     string        `json:"userLogin"`
	Peers         []cloudDevice `json:"peers"`
	Self          cloudDevice   `json:"self,omitempty"`
}

type cloudStreamMessage struct {
	Type          string        `json:"type"`
	Revision      int64         `json:"revision"`
	Self          cloudDevice   `json:"self,omitempty"`
	Peers         []cloudDevice `json:"peers,omitempty"`
	Peer          cloudDevice   `json:"peer,omitempty"`
	NodeID        int64         `json:"nodeId,omitempty"`
	DeviceID      string        `json:"deviceId,omitempty"`
	ApprovalState string        `json:"approvalState,omitempty"`
}

type mapSnapshot struct {
	Revision       int64
	EventSeq       int64
	Self           cloudDevice
	Peers          []cloudDevice
	ApprovalState  string
	AccountLabel   string
	DNSName        string
	CertDomain     string
	UserLogin      string
	CloudReachable bool
	UpdatedAt      time.Time
}

type cacheDevice struct {
	NodeID        int64             `json:"nodeId"`
	NodePubKey    key.NodePublic    `json:"nodePubKey"`
	MachinePubKey key.MachinePublic `json:"machinePubKey"`
	DiscoPubKey   key.DiscoPublic   `json:"discoPubKey"`
	IP4           string            `json:"ip4"`
	Endpoints     []netip.AddrPort  `json:"endpoints,omitempty"`
}

type netmapCacheFile struct {
	SavedAt  time.Time     `json:"savedAt"`
	Revision int64         `json:"revision"`
	Self     cacheDevice   `json:"self"`
	Peers    []cacheDevice `json:"peers"`
}

type tailcfgKeyState struct {
	MachinePrivate key.MachinePrivate
	MachinePublic  key.MachinePublic
	NodePublic     key.NodePublic
}

type localMapRequest struct {
	Request tailcfg.MapRequest
}
