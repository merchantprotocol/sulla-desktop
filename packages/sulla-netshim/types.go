// SPDX-License-Identifier: GPL-2.0-or-later

package netshim

import (
	"net/http"
	"net/netip"
	"time"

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

type cloudSelfSnapshot struct {
	cloudDevice
	AssignedIP4  *string `json:"assignedIp4,omitempty"`
	AccountLabel *string `json:"acctLabel,omitempty"`
	DNSName      *string `json:"dnsName,omitempty"`
	CertDomain   *string `json:"certDomain,omitempty"`
	UserLogin    *string `json:"userLogin,omitempty"`
}

func (s cloudSelfSnapshot) applyTo(snapshot mapSnapshot) mapSnapshot {
	device := s.cloudDevice
	previous := snapshot.Self
	if device.DeviceID == "" {
		device.DeviceID = previous.DeviceID
	}
	if device.NodeID == 0 {
		device.NodeID = previous.NodeID
	}
	if device.NodeLabel == "" {
		device.NodeLabel = previous.NodeLabel
	}
	if device.NodePubKey.IsZero() {
		device.NodePubKey = previous.NodePubKey
	}
	if device.MachinePubKey.IsZero() {
		device.MachinePubKey = previous.MachinePubKey
	}
	if device.DiscoPubKey.IsZero() {
		device.DiscoPubKey = previous.DiscoPubKey
	}
	if device.IP4 == "" && s.AssignedIP4 != nil {
		device.IP4 = *s.AssignedIP4
	}
	if device.IP4 == "" {
		device.IP4 = previous.IP4
	}
	if device.Endpoints == nil {
		device.Endpoints = previous.Endpoints
	}
	if device.DeviceName == "" {
		device.DeviceName = previous.DeviceName
	}
	if device.DeviceType == "" {
		device.DeviceType = previous.DeviceType
	}
	if device.ApprovalState == "" {
		device.ApprovalState = previous.ApprovalState
	}
	snapshot.Self = device
	if s.AccountLabel != nil {
		snapshot.AccountLabel = *s.AccountLabel
	}
	if s.DNSName != nil {
		snapshot.DNSName = *s.DNSName
	}
	if s.CertDomain != nil && *s.CertDomain != "" {
		snapshot.CertDomain = *s.CertDomain
	} else if snapshot.DNSName != "" {
		snapshot.CertDomain = snapshot.DNSName
	} else if s.CertDomain != nil {
		snapshot.CertDomain = ""
	}
	if s.UserLogin != nil {
		snapshot.UserLogin = *s.UserLogin
	}
	return snapshot
}

func (s cloudSelfSnapshot) hasSnapshotData() bool {
	return s.NodeID > 0 || s.DeviceID != "" || s.DeviceName != "" || s.AssignedIP4 != nil || s.AccountLabel != nil || s.DNSName != nil || s.CertDomain != nil || s.UserLogin != nil
}

type cloudListedDevice struct {
	DeviceID      string `json:"deviceId"`
	NodeID        int64  `json:"nodeId"`
	DeviceName    string `json:"deviceName,omitempty"`
	Name          string `json:"name,omitempty"`
	DeviceType    string `json:"deviceType,omitempty"`
	Type          string `json:"type,omitempty"`
	ApprovalState string `json:"approvalState"`
	AssignedIP4   string `json:"assignedIp4,omitempty"`
	IP4           string `json:"ip4,omitempty"`
}

func (d cloudListedDevice) toDevice() Device {
	name := d.DeviceName
	if name == "" {
		name = d.Name
	}
	deviceType := d.DeviceType
	if deviceType == "" {
		deviceType = d.Type
	}
	ip4 := d.AssignedIP4
	if ip4 == "" {
		ip4 = d.IP4
	}
	return Device{DeviceID: d.DeviceID, NodeID: d.NodeID, Name: name, Type: deviceType, State: d.ApprovalState, IP4: ip4}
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
	Type          string            `json:"type"`
	Revision      int64             `json:"revision"`
	Self          cloudSelfSnapshot `json:"self,omitempty"`
	Peers         []cloudDevice     `json:"peers,omitempty"`
	Peer          cloudDevice       `json:"peer,omitempty"`
	NodeID        int64             `json:"nodeId,omitempty"`
	DeviceID      string            `json:"deviceId,omitempty"`
	ApprovalState string            `json:"approvalState,omitempty"`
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
	Machine            key.MachinePublic
	NodeKey            key.NodePublic
	DiscoKey           key.DiscoPublic
	Endpoints          []netip.AddrPort
	EndpointGeneration uint64
}
