package broker

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appattest"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/testdatabase"
)

func retentionTestDevice(id string) appstore.Device {
	return appstore.Device{ID: id, Environment: "Sandbox", ProofHash: sha256.Sum256([]byte("installation " + id))}
}

// registerRetentionTestKey registers a new App Attest key for device on claim.
func registerRetentionTestKey(t *testing.T, b *Broker, claimID string, device appstore.Device, check AppCheckProof) (string, error) {
	t.Helper()
	ctx := context.Background()
	var host string
	if err := b.pool.QueryRow(ctx, "SELECT host_node_id FROM pairing_claims WHERE id=$1", claimID).Scan(&host); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	r := appattest.Request{Issuer: b.config.CredentialIssuer, Subject: claimID, HostNodeID: host, AppNodeID: strings.Repeat("b", 64),
		RefreshHash: sha256.Sum256([]byte("app refresh")), ProofHash: device.ProofHash, AppCheckHash: sha256.Sum256(check.JTIHash[:]),
		DeviceID: device.ID, KeyID: base64.StdEncoding.EncodeToString(key), BundleVersion: "4"}
	challenge, err := b.CreateAttestationChallenge(ctx, r, "register", check)
	if err != nil {
		return "", err
	}
	nonce, err := base64.RawURLEncoding.DecodeString(challenge.Challenge)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := r.Hash("register", [32]byte(nonce))
	if err != nil {
		t.Fatal(err)
	}
	return r.KeyID, b.RegisterAttestationKey(ctx, r, challenge.Challenge, digest[:], check, device)
}

// Registration needs no subscription, so one device cannot fill the global
// key capacity: it may hold only a few keys.
func TestAttestationKeysAreCappedPerDevice(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	claim, err := service.CreateBootstrapPairingClaim(context.Background(), strings.Repeat("a", 64), postgresTestHash("claim"), postgresTestHash("host"))
	if err != nil {
		t.Fatal(err)
	}
	device := retentionTestDevice("22222222-2222-4222-8222-222222222222")
	for index := range maxAttestationKeysPerDevice {
		if _, err := registerRetentionTestKey(t, service, claim.ClaimID, device, postgresTestAppCheck(now, "cap-"+string(rune('a'+index)))); err != nil {
			t.Fatalf("key %d: %v", index, err)
		}
	}
	if _, err := registerRetentionTestKey(t, service, claim.ClaimID, device, postgresTestAppCheck(now, "cap-over")); !errors.Is(err, ErrAttestationCapacity) {
		t.Fatalf("key over the device cap = %v, want %v", err, ErrAttestationCapacity)
	}
	other := retentionTestDevice("33333333-3333-4333-8333-333333333333")
	if _, err := registerRetentionTestKey(t, service, claim.ClaimID, other, postgresTestAppCheck(now, "cap-other")); err != nil {
		t.Fatalf("another device: %v", err)
	}
}

// A key no endpoint references is pruned once idle; a key that approved an
// endpoint stays registered so its phone can still link a subscription.
func TestIdleUnreferencedAttestationKeysArePruned(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	reapprovalBootstrap(t, service, now, postgresTestSecret("vrr_", 141), strings.Repeat("f", 64), postgresTestSecret("vrr_", 142))
	var referenced string
	if err := pool.QueryRow(ctx, `SELECT attestation_key_id FROM endpoints WHERE kind = 'app'`).Scan(&referenced); err != nil {
		t.Fatal(err)
	}
	abandoned, err := service.CreateBootstrapPairingClaim(ctx, strings.Repeat("c", 64), postgresTestHash("claim-abandoned"), postgresTestHash("host-abandoned"))
	if err != nil {
		t.Fatal(err)
	}
	idleDevice := retentionTestDevice("44444444-4444-4444-8444-444444444444")
	idle, err := registerRetentionTestKey(t, service, abandoned.ClaimID, idleDevice, postgresTestAppCheck(now, "idle"))
	if err != nil {
		t.Fatal(err)
	}

	now = now.Add(attestationKeyIdleRetention - time.Minute)
	claim, err := service.CreateBootstrapPairingClaim(ctx, strings.Repeat("d", 64), postgresTestHash("claim-before"), postgresTestHash("host-before"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registerRetentionTestKey(t, service, claim.ClaimID, retentionTestDevice("55555555-5555-4555-8555-555555555555"), postgresTestAppCheck(now, "before")); err != nil {
		t.Fatal(err)
	}
	if !retentionTestKeyExists(t, service, idle) {
		t.Fatal("key pruned before its idle retention elapsed")
	}

	now = now.Add(2 * time.Minute)
	claim, err = service.CreateBootstrapPairingClaim(ctx, strings.Repeat("e", 64), postgresTestHash("claim-after"), postgresTestHash("host-after"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registerRetentionTestKey(t, service, claim.ClaimID, retentionTestDevice("66666666-6666-4666-8666-666666666666"), postgresTestAppCheck(now, "after")); err != nil {
		t.Fatal(err)
	}
	if retentionTestKeyExists(t, service, idle) {
		t.Fatal("idle unreferenced key was not pruned")
	}
	if !retentionTestKeyExists(t, service, referenced) {
		t.Fatal("key referenced by an app endpoint was pruned")
	}
}

func retentionTestKeyExists(t *testing.T, b *Broker, keyID string) bool {
	t.Helper()
	var exists bool
	if err := b.pool.QueryRow(context.Background(), `SELECT EXISTS(SELECT 1 FROM pairing_attestation_keys WHERE key_id = $1)`, keyID).Scan(&exists); err != nil {
		t.Fatal(err)
	}
	return exists
}
