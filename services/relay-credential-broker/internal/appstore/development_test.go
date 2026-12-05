package appstore

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"
)

const developmentTestSecret = "development-app-store-proof-at-least-32-bytes"
const developmentTestDevice = "11111111-1111-4111-8111-111111111111"

func TestDevelopmentVerifierRejectsInvalidProofs(t *testing.T) {
	verifier, err := NewDevelopmentVerifier(developmentTestSecret, nil)
	if err != nil {
		t.Fatal(err)
	}
	device := Device{ID: developmentTestDevice, Environment: "Sandbox"}
	nonce := strings.Repeat("ab", 32)
	for name, signed := range map[string]string{
		"empty":             "",
		"bare secret":       developmentTestSecret,
		"missing nonce":     "." + developmentTestSecret,
		"missing secret":    nonce + ".",
		"missing period":    nonce + developmentTestSecret,
		"wrong secret":      nonce + "." + strings.Repeat("x", 32),
		"extra suffix":      nonce + "." + developmentTestSecret + ".extra",
		"short nonce":       nonce[:62] + "." + developmentTestSecret,
		"long nonce":        nonce + "ab." + developmentTestSecret,
		"odd nonce":         nonce[:63] + "." + developmentTestSecret,
		"nonhex nonce":      strings.Repeat("gg", 32) + "." + developmentTestSecret,
		"uppercase nonce":   strings.ToUpper(nonce) + "." + developmentTestSecret,
		"nonce whitespace":  " " + nonce[1:] + "." + developmentTestSecret,
		"secret whitespace": nonce + ". " + developmentTestSecret,
	} {
		t.Run(name, func(t *testing.T) {
			verified, err := verifier.VerifyDevice(context.Background(), Proof{
				SignedAppTransaction: signed,
				DeviceVerificationID: developmentTestDevice,
			})
			if !errors.Is(err, ErrProofInvalid) || verified != (Device{}) {
				t.Fatalf("invalid device proof returned device=%+v, error=%v", verified, err)
			}
			entitlement, err := verifier.VerifySubscription(context.Background(), device, signed)
			if !errors.Is(err, ErrProofInvalid) || entitlement != (Entitlement{}) {
				t.Fatalf("invalid subscription proof returned entitlement=%+v, error=%v", entitlement, err)
			}
		})
	}
	if _, err := verifier.VerifyDevice(context.Background(), Proof{
		SignedAppTransaction: nonce + "." + developmentTestSecret,
		DeviceVerificationID: "not-a-device",
	}); !errors.Is(err, ErrDeviceInvalid) {
		t.Fatalf("malformed device error = %v, want %v", err, ErrDeviceInvalid)
	}
}

func TestDevelopmentVerifierAcceptsVerbatimSecretAndPreservesEntitlement(t *testing.T) {
	now := time.Date(2026, time.September, 5, 12, 0, 0, 0, time.UTC)
	secret := " " + developmentTestSecret + ".with.periods "
	verifier, err := NewDevelopmentVerifier(secret, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	signed := strings.Repeat("01", 32) + "." + secret
	device, err := verifier.VerifyDevice(context.Background(), Proof{
		SignedAppTransaction: signed,
		DeviceVerificationID: strings.ToUpper(developmentTestDevice),
	})
	if err != nil {
		t.Fatal(err)
	}
	if device.ID != developmentTestDevice || device.Environment != "Sandbox" || device.ProofHash == ([sha256.Size]byte{}) {
		t.Fatalf("unexpected development device: %+v", device)
	}
	entitlement, err := verifier.VerifySubscription(context.Background(), device, signed)
	if err != nil {
		t.Fatal(err)
	}
	deviceHash := sha256.Sum256([]byte(developmentTestDevice))
	if entitlement.AppTransactionID != base64.RawURLEncoding.EncodeToString(deviceHash[:]) ||
		entitlement.ProofHash == ([sha256.Size]byte{}) || entitlement.ProofHash == device.ProofHash ||
		entitlement.Environment != "Sandbox" ||
		entitlement.ProductID != "com.hansjm10.volt.pro.annual" ||
		entitlement.SubscriptionGroupID != "development" ||
		entitlement.Status != StatusActive || !entitlement.Active(now) ||
		!entitlement.EntitledUntil.Equal(now.Add(24*time.Hour)) ||
		!entitlement.SourceSignedAt.Equal(now) || !entitlement.VerifiedAt.Equal(now) {
		t.Fatalf("unexpected development entitlement: %+v", entitlement)
	}
	reconciled, err := verifier.ReconcileEntitlement(context.Background(), entitlement.AppTransactionID, "Sandbox")
	if err != nil {
		t.Fatal(err)
	}
	wantReconciled := entitlement
	wantReconciled.ProofHash = [sha256.Size]byte{}
	if reconciled != wantReconciled {
		t.Fatalf("reconciliation = %+v, want %+v", reconciled, wantReconciled)
	}
	if _, err := verifier.VerifyNotification(context.Background(), "notification"); !errors.Is(err, ErrProofInvalid) {
		t.Fatalf("development notification error = %v, want %v", err, ErrProofInvalid)
	}
}

func TestDevelopmentVerifierProofIdentitySurvivesRetriesAndRecreation(t *testing.T) {
	now := time.Date(2026, time.September, 5, 12, 0, 0, 0, time.UTC)
	verifier, err := NewDevelopmentVerifier(developmentTestSecret, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	proof := Proof{
		SignedAppTransaction: strings.Repeat("ab", 32) + "." + developmentTestSecret,
		DeviceVerificationID: developmentTestDevice,
	}
	verify := func() (Device, Entitlement) {
		t.Helper()
		device, err := verifier.VerifyDevice(context.Background(), proof)
		if err != nil {
			t.Fatal(err)
		}
		entitlement, err := verifier.VerifySubscription(context.Background(), device, proof.SignedAppTransaction)
		if err != nil {
			t.Fatal(err)
		}
		return device, entitlement
	}
	firstDevice, firstEntitlement := verify()
	for _, recreate := range []bool{false, true} {
		now = now.Add(time.Minute)
		if recreate {
			verifier, err = NewDevelopmentVerifier(developmentTestSecret, func() time.Time { return now })
			if err != nil {
				t.Fatal(err)
			}
		}
		device, entitlement := verify()
		if device != firstDevice || entitlement.ProofHash != firstEntitlement.ProofHash ||
			entitlement.AppTransactionID != firstEntitlement.AppTransactionID {
			t.Fatalf("retry changed proof or subscription identity (recreate=%v)", recreate)
		}
	}
}

func TestDevelopmentVerifierDistinguishesProofInstances(t *testing.T) {
	now := time.Date(2026, time.September, 5, 12, 0, 0, 0, time.UTC)
	secondDevice := "22222222-2222-4222-8222-222222222222"
	firstNonce := strings.Repeat("ab", 32)
	seen := make(map[[sha256.Size]byte]bool)
	var firstAppTransactionID string
	for _, test := range []struct {
		name   string
		secret string
		device string
		nonce  string
	}{
		{"first", developmentTestSecret, developmentTestDevice, firstNonce},
		{"fresh nonce", developmentTestSecret, developmentTestDevice, strings.Repeat("cd", 32)},
		{"different device", developmentTestSecret, secondDevice, firstNonce},
		{"different configured secret", developmentTestSecret + "-other", developmentTestDevice, firstNonce},
	} {
		t.Run(test.name, func(t *testing.T) {
			verifier, err := NewDevelopmentVerifier(test.secret, func() time.Time { return now })
			if err != nil {
				t.Fatal(err)
			}
			signed := test.nonce + "." + test.secret
			device, err := verifier.VerifyDevice(context.Background(), Proof{
				SignedAppTransaction: signed,
				DeviceVerificationID: test.device,
			})
			if err != nil {
				t.Fatal(err)
			}
			entitlement, err := verifier.VerifySubscription(context.Background(), device, signed)
			if err != nil {
				t.Fatal(err)
			}
			for _, hash := range [][sha256.Size]byte{device.ProofHash, entitlement.ProofHash} {
				if hash == ([sha256.Size]byte{}) || seen[hash] {
					t.Fatal("distinct proof instance did not produce a unique nonzero identity")
				}
				seen[hash] = true
			}
			if test.name == "first" {
				firstAppTransactionID = entitlement.AppTransactionID
			} else if (entitlement.AppTransactionID == firstAppTransactionID) != (test.device == developmentTestDevice) {
				t.Fatal("subscription identity must depend only on device identity")
			}
		})
	}
}
