package appstore

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"time"
)

type DevelopmentVerifier struct {
	proofHash [sha256.Size]byte
	now       func() time.Time
}

func NewDevelopmentVerifier(proof string, now func() time.Time) (*DevelopmentVerifier, error) {
	if len(strings.TrimSpace(proof)) < 32 {
		return nil, errors.New("development App Store proof must contain at least 32 characters")
	}
	if now == nil {
		now = time.Now
	}
	return &DevelopmentVerifier{
		proofHash: sha256.Sum256([]byte(proof)),
		now:       now,
	}, nil
}

// developmentProof parses "<64 hex nonce>.<configured secret>".
func (v *DevelopmentVerifier) developmentProof(signed string) ([]byte, [sha256.Size]byte, error) {
	nonceText, secret, ok := strings.Cut(signed, ".")
	if !ok || len(nonceText) != 2*sha256.Size {
		return nil, [sha256.Size]byte{}, ErrProofInvalid
	}
	nonce, err := hex.DecodeString(nonceText)
	if err != nil || hex.EncodeToString(nonce) != nonceText {
		return nil, [sha256.Size]byte{}, ErrProofInvalid
	}
	provided := sha256.Sum256([]byte(secret))
	if !equalBytes(provided[:], v.proofHash[:]) {
		return nil, [sha256.Size]byte{}, ErrProofInvalid
	}
	return nonce, provided, nil
}

// developmentProofHash is stable across retries of one proof instance, but
// independent of the claim or endpoint the request targets.
func developmentProofHash(domain string, provided [sha256.Size]byte, deviceID string, nonce []byte) [sha256.Size]byte {
	identityHash := sha256.Sum256([]byte(deviceID))
	identity := append([]byte(domain+"\x00"), provided[:]...)
	identity = append(identity, identityHash[:]...)
	identity = append(identity, nonce...)
	return sha256.Sum256(identity)
}

func (v *DevelopmentVerifier) VerifyDevice(
	_ context.Context,
	proof Proof,
) (Device, error) {
	nonce, provided, err := v.developmentProof(proof.SignedAppTransaction)
	if err != nil {
		return Device{}, err
	}
	deviceID, ok := canonicalUUID(proof.DeviceVerificationID)
	if !ok {
		return Device{}, ErrDeviceInvalid
	}
	return Device{
		ID:          deviceID,
		Environment: "Sandbox",
		ProofHash:   developmentProofHash("volt-development-app-store-device", provided, deviceID, nonce),
	}, nil
}

func (v *DevelopmentVerifier) SubscriptionProofHash(
	device Device,
	signedTransaction string,
) ([sha256.Size]byte, error) {
	nonce, provided, err := v.developmentProof(signedTransaction)
	if err != nil {
		return [sha256.Size]byte{}, err
	}
	deviceID, ok := canonicalUUID(device.ID)
	if !ok || device.Environment != "Sandbox" {
		return [sha256.Size]byte{}, ErrDeviceInvalid
	}
	return developmentProofHash("volt-development-app-store-subscription", provided, deviceID, nonce), nil
}

// VerifySubscription accepts the configured development proof as the device's
// Volt Pro transaction. Each development device is its own subscriber.
func (v *DevelopmentVerifier) VerifySubscription(
	_ context.Context,
	device Device,
	signedTransaction string,
) (Entitlement, error) {
	proofHash, err := v.SubscriptionProofHash(device, signedTransaction)
	if err != nil {
		return Entitlement{}, err
	}
	now := v.now().UTC()
	deviceID, _ := canonicalUUID(device.ID)
	identityHash := sha256.Sum256([]byte(deviceID))
	return Entitlement{
		AppTransactionID:    base64.RawURLEncoding.EncodeToString(identityHash[:]),
		ProofHash:           proofHash,
		Environment:         "Sandbox",
		ProductID:           "com.hansjm10.volt.pro.annual",
		SubscriptionGroupID: "development",
		Status:              StatusActive,
		EntitledUntil:       now.Add(24 * time.Hour),
		SourceSignedAt:      now,
		VerifiedAt:          now,
	}, nil
}

func (v *DevelopmentVerifier) ReconcileEntitlement(
	_ context.Context,
	appTransactionID string,
	environment string,
) (Entitlement, error) {
	if !identifierPattern.MatchString(appTransactionID) || environment != "Sandbox" {
		return Entitlement{}, ErrProofInvalid
	}
	now := v.now().UTC()
	return Entitlement{
		AppTransactionID:    appTransactionID,
		Environment:         "Sandbox",
		ProductID:           "com.hansjm10.volt.pro.annual",
		SubscriptionGroupID: "development",
		Status:              StatusActive,
		EntitledUntil:       now.Add(24 * time.Hour),
		SourceSignedAt:      now,
		VerifiedAt:          now,
	}, nil
}

func (v *DevelopmentVerifier) VerifyNotification(
	_ context.Context,
	_ string,
) (Notification, error) {
	return Notification{}, ErrProofInvalid
}
