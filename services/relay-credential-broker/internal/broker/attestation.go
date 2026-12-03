package broker

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appattest"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
)

type AttestationVerifier interface {
	VerifyAttestation(string, []byte, [32]byte, string) ([]byte, error)
	VerifyAssertion([]byte, []byte, [32]byte, string) (uint32, error)
}

type ApprovalAttestation struct {
	Request   appattest.Request
	Challenge string
	Assertion []byte
}

var ErrAttestationInvalid = errors.New("pairing attestation is invalid")
var ErrAttestationCapacity = errors.New("pairing attestation capacity reached")

const attestationCapacityLockID int64 = 8_606_146_524_991_413_124
const attestationChallengeTTL = 2 * time.Minute

// A key no endpoint references is deleted once idle this long. The app
// replaces a key the broker reports unregistered, so pruning costs at most
// a new attestation; a referenced key stays usable for linking.
const attestationKeyIdleRetention = 24 * time.Hour

// Registration needs no subscription, so each device may hold only a few
// keys; otherwise one device could fill the global key capacity.
const maxAttestationKeysPerDevice = 4

type AttestationChallenge struct {
	Challenge     string    `json:"challenge"`
	ExpiresAt     time.Time `json:"expiresAt"`
	KeyRegistered bool      `json:"keyRegistered"`
}

// CreateAttestationChallenge persists a single-use challenge bound to the exact
// request and verified App Check token. Challenge issuance does not consume the
// token: final approval consumes it in the credential transaction.
func (b *Broker) CreateAttestationChallenge(ctx context.Context, request appattest.Request, purpose string, appCheck AppCheckProof) (AttestationChallenge, error) {
	// Link challenges are bound to a paired endpoint by CreateLinkChallenge.
	if request.Validate() != nil || (purpose != "register" && purpose != "approve") ||
		!appCheck.ReplayProtected || appCheck.JTIHash == (SecretHash{}) || appCheck.AppID == "" || request.Issuer != b.config.CredentialIssuer {
		return AttestationChallenge{}, ErrAttestationInvalid
	}
	tx, err := b.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return AttestationChallenge{}, err
	}
	defer rollback(tx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", attestationCapacityLockID); err != nil {
		return AttestationChallenge{}, err
	}
	now := b.now().UTC()
	if !now.Before(appCheck.ExpiresAt) {
		return AttestationChallenge{}, ErrAppCheckInvalid
	}
	var consumed bool
	if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM consumed_app_check_tokens WHERE jti_hash = $1)", appCheck.JTIHash[:]).Scan(&consumed); err != nil {
		return AttestationChallenge{}, err
	}
	if consumed {
		return AttestationChallenge{}, ErrAppCheckReplay
	}
	claim, err := lockPairingClaim(ctx, tx, request.Subject)
	if err != nil {
		return AttestationChallenge{}, err
	}
	if claim.HostNodeID != request.HostNodeID {
		return AttestationChallenge{}, ErrAttestationInvalid
	}
	if !now.Before(claim.ExpiresAt) {
		return AttestationChallenge{}, ErrClaimExpired
	}
	if err = b.reserveChallengeCapacity(ctx, tx, now); err != nil {
		return AttestationChallenge{}, err
	}
	var registered bool
	if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM pairing_attestation_keys WHERE key_id = $1)", request.KeyID).Scan(&registered); err != nil {
		return AttestationChallenge{}, err
	}
	if purpose == "register" && registered {
		return AttestationChallenge{KeyRegistered: true}, nil
	}
	if purpose == "approve" && !registered {
		return AttestationChallenge{}, ErrAttestationInvalid
	}
	expires := now.Add(attestationChallengeTTL)
	if claim.ExpiresAt.Before(expires) {
		expires = claim.ExpiresAt
	}
	challenge, err := insertAttestationChallenge(ctx, tx, request, purpose, appCheck, now, expires)
	if err != nil {
		return AttestationChallenge{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return AttestationChallenge{}, err
	}
	challenge.KeyRegistered = registered
	return challenge, nil
}

func (b *Broker) reserveChallengeCapacity(ctx context.Context, tx pgx.Tx, now time.Time) error {
	if _, err := tx.Exec(ctx, "DELETE FROM pairing_attestation_challenges WHERE expires_at <= $1", now); err != nil {
		return err
	}
	var count int
	if err := tx.QueryRow(ctx, "SELECT count(*) FROM pairing_attestation_challenges").Scan(&count); err != nil {
		return err
	}
	if count >= b.config.MaxClaims*4 {
		return ErrAttestationCapacity
	}
	return nil
}

// insertAttestationChallenge stores a single-use nonce bound to the exact
// request. Claim purposes bind the claim ID; link binds the app endpoint ID
// and records issuance as the subscription transfer fence.
func insertAttestationChallenge(ctx context.Context, tx pgx.Tx, request appattest.Request, purpose string, appCheck AppCheckProof, now, expires time.Time) (AttestationChallenge, error) {
	var nonce [32]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return AttestationChallenge{}, err
	}
	requestHash, err := request.Hash(purpose, nonce)
	if err != nil {
		return AttestationChallenge{}, ErrAttestationInvalid
	}
	if appCheck.ExpiresAt.Before(expires) {
		expires = appCheck.ExpiresAt
	}
	var claimID, endpointID, issuedAt any
	if purpose == "link" {
		endpointID, issuedAt = request.Subject, now
	} else {
		claimID = request.Subject
	}
	nonceHash := sha256.Sum256(nonce[:])
	result, err := tx.Exec(ctx, `
		INSERT INTO pairing_attestation_challenges
		(nonce_hash, purpose, claim_id, endpoint_id, issued_at, key_id, request_hash, app_check_jti_hash, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING
	`, nonceHash[:], purpose, claimID, endpointID, issuedAt, request.KeyID, requestHash[:], appCheck.JTIHash[:], expires)
	if err != nil {
		return AttestationChallenge{}, fmt.Errorf("create attestation challenge: %w", err)
	}
	if result.RowsAffected() != 1 {
		return AttestationChallenge{}, ErrAttestationInvalid
	}
	return AttestationChallenge{Challenge: base64.RawURLEncoding.EncodeToString(nonce[:]), ExpiresAt: expires}, nil
}

// RegisterAttestationKey consumes a registration challenge and records immutable
// device ownership of the key. Registration needs no subscription: a key proves
// a genuine installation, and pairing or linking decides any payer separately.
// A lost-response retry can confirm the exact committed object; it cannot
// overwrite a public key, counter, or device binding.
func (b *Broker) RegisterAttestationKey(ctx context.Context, request appattest.Request, challenge string, object []byte, appCheck AppCheckProof, device appstore.Device) (resultErr error) {
	stage := "registration_request"
	defer func() {
		if errors.Is(resultErr, ErrAttestationInvalid) {
			resultErr = &attestationRejection{reason: stage, cause: resultErr}
		}
	}()
	if b.config.AttestationVerifier == nil || request.Issuer != b.config.CredentialIssuer ||
		request.Validate() != nil || !requestMatchesDevice(request, device) ||
		!appCheck.ReplayProtected || appCheck.JTIHash == (SecretHash{}) || len(object) == 0 || len(object) > 24*1024 {
		return ErrAttestationInvalid
	}
	tx, err := b.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer rollback(tx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", attestationCapacityLockID); err != nil {
		return err
	}
	now := b.now().UTC()
	stage = "registration_validity"
	if !now.Before(appCheck.ExpiresAt) {
		return ErrAttestationInvalid
	}
	claim, err := lockPairingClaim(ctx, tx, request.Subject)
	if err != nil {
		return err
	}
	stage = "registration_claim"
	if !now.Before(claim.ExpiresAt) || claim.HostNodeID != request.HostNodeID {
		return ErrAttestationInvalid
	}
	registrationHash := sha256.Sum256(object)
	deviceHash := sha256.Sum256([]byte(request.DeviceID))
	var existingHash, existingDevice []byte
	err = tx.QueryRow(ctx, "SELECT registration_hash, device_id_hash FROM pairing_attestation_keys WHERE key_id=$1 FOR UPDATE", request.KeyID).Scan(&existingHash, &existingDevice)
	stage = "registration_owner"
	if err == nil {
		if !bytes.Equal(existingHash, registrationHash[:]) || !bytes.Equal(existingDevice, deviceHash[:]) {
			return ErrAttestationInvalid
		}
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	// A pruned key cannot return: Apple attests a key once, and a fresh
	// challenge is bound into every attestation, so no counter is forgotten.
	if _, err = tx.Exec(ctx, `
		DELETE FROM pairing_attestation_keys k
		WHERE k.last_used_at <= $1
		  AND NOT EXISTS (SELECT 1 FROM endpoints e WHERE e.attestation_key_id = k.key_id)
	`, now.Add(-attestationKeyIdleRetention)); err != nil {
		return fmt.Errorf("prune idle attestation keys: %w", err)
	}
	var deviceKeys int
	if err = tx.QueryRow(ctx, "SELECT count(*) FROM pairing_attestation_keys WHERE device_id_hash = $1", deviceHash[:]).Scan(&deviceKeys); err != nil {
		return err
	}
	if deviceKeys >= maxAttestationKeysPerDevice {
		return ErrAttestationCapacity
	}
	// Capacity exhaustion fails closed.
	var count int
	if err = tx.QueryRow(ctx, "SELECT count(*) FROM pairing_attestation_keys").Scan(&count); err != nil {
		return err
	}
	if count >= b.config.MaxEndpoints*2 {
		return ErrAttestationCapacity
	}
	stage = "registration_challenge"
	digest, err := consumeAttestationChallenge(ctx, tx, request, "register", challenge, appCheck, now)
	if err != nil {
		return err
	}
	stage = "apple_verification"
	publicKey, err := b.config.AttestationVerifier.VerifyAttestation(request.KeyID, object, digest, request.BundleVersion)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrAttestationInvalid, err)
	}
	stage = "registration_public_key"
	if len(publicKey) != 65 {
		return ErrAttestationInvalid
	}
	if _, err = tx.Exec(ctx, `INSERT INTO pairing_attestation_keys
		(key_id,public_key,registration_hash,device_id_hash,created_at,last_used_at)
		VALUES ($1,$2,$3,$4,$5,$5)`, request.KeyID, publicKey, registrationHash[:], deviceHash[:], now); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// requestMatchesDevice binds a signed request to verified installation
// evidence. Subscription evidence is matched by the operation that uses it.
func requestMatchesDevice(request appattest.Request, device appstore.Device) bool {
	return device.ProofHash != [32]byte{} && request.ProofHash == device.ProofHash && request.DeviceID == device.ID
}

// consumeAssertion verifies one request-bound App Attest assertion inside the
// caller's transaction: the key must belong to the requesting device, the
// challenge is consumed, and the counter must increase. Callers check that
// the request names their subject, node, refresh secret and proofs.
func (b *Broker) consumeAssertion(ctx context.Context, tx pgx.Tx, purpose string, device appstore.Device, appCheck AppCheckProof, proof ApprovalAttestation, now time.Time) (resultErr error) {
	// Diagnostics name the operation: approval_* for pairing, link_* for linking.
	operation := map[string]string{"approve": "approval", "link": "link"}[purpose]
	stage := operation + "_request"
	defer func() {
		if errors.Is(resultErr, ErrAttestationInvalid) {
			resultErr = &attestationRejection{reason: stage, cause: resultErr}
		}
	}()
	r := proof.Request
	if b.config.AttestationVerifier == nil || r.Issuer != b.config.CredentialIssuer ||
		!requestMatchesDevice(r, device) || !appCheck.ReplayProtected || appCheck.JTIHash == (SecretHash{}) {
		return ErrAttestationInvalid
	}
	var publicKey, deviceHash []byte
	var previousCounter int64
	stage = operation + "_key"
	err := tx.QueryRow(ctx, `SELECT public_key, assertion_counter, device_id_hash
		FROM pairing_attestation_keys WHERE key_id=$1 FOR UPDATE`, r.KeyID).Scan(&publicKey, &previousCounter, &deviceHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrAttestationInvalid
	}
	if err != nil {
		return err
	}
	expectedDevice := sha256.Sum256([]byte(r.DeviceID))
	stage = operation + "_owner"
	if !bytes.Equal(deviceHash, expectedDevice[:]) {
		return ErrAttestationInvalid
	}
	stage = operation + "_challenge"
	digest, err := consumeAttestationChallenge(ctx, tx, r, purpose, proof.Challenge, appCheck, now)
	if err != nil {
		return err
	}
	stage = "apple_verification"
	counter, err := b.config.AttestationVerifier.VerifyAssertion(publicKey, proof.Assertion, digest, r.BundleVersion)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrAttestationInvalid, err)
	}
	stage = operation + "_counter"
	if int64(counter) <= previousCounter {
		return ErrAttestationInvalid
	}
	_, err = tx.Exec(ctx, "UPDATE pairing_attestation_keys SET assertion_counter=$2,last_used_at=$3 WHERE key_id=$1", r.KeyID, int64(counter), now)
	return err
}

func decodeChallenge(challenge string) ([32]byte, error) {
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(challenge)
	if err != nil || len(decoded) != 32 || base64.RawURLEncoding.EncodeToString(decoded) != challenge {
		return [32]byte{}, ErrAttestationInvalid
	}
	return [32]byte(decoded), nil
}

func consumeAttestationChallenge(ctx context.Context, tx pgx.Tx, request appattest.Request, purpose, challenge string, appCheck AppCheckProof, now time.Time) ([32]byte, error) {
	nonce, err := decodeChallenge(challenge)
	if err != nil {
		return [32]byte{}, err
	}
	digest, err := request.Hash(purpose, nonce)
	if err != nil {
		return [32]byte{}, ErrAttestationInvalid
	}
	nonceHash := sha256.Sum256(nonce[:])
	// The subject is the claim for register/approve and the endpoint for link.
	result, err := tx.Exec(ctx, `
		UPDATE pairing_attestation_challenges SET consumed_at = $1
		WHERE nonce_hash = $2 AND purpose = $3 AND COALESCE(claim_id, endpoint_id::text) = $4 AND key_id = $5
		AND request_hash = $6 AND app_check_jti_hash = $7 AND expires_at > $1 AND consumed_at IS NULL
	`, now, nonceHash[:], purpose, request.Subject, request.KeyID, digest[:], appCheck.JTIHash[:])
	if err != nil {
		return [32]byte{}, err
	}
	if result.RowsAffected() != 1 {
		return [32]byte{}, ErrAttestationInvalid
	}
	return digest, nil
}

// AttestationKeyRegistered lets an installation recover after losing the
// registration response, without attesting the same one-time key twice.
func (b *Broker) AttestationKeyRegistered(ctx context.Context, request appattest.Request, check AppCheckProof, device appstore.Device) (bool, error) {
	if request.Validate() != nil || request.Issuer != b.config.CredentialIssuer ||
		!requestMatchesDevice(request, device) || !check.ReplayProtected ||
		check.JTIHash == (SecretHash{}) || !b.now().Before(check.ExpiresAt) {
		return false, ErrAttestationInvalid
	}
	deviceHash := sha256.Sum256([]byte(request.DeviceID))
	var registered bool
	err := b.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pairing_attestation_keys k
		JOIN pairing_claims c ON c.id=$3 AND c.host_node_id=$4 AND c.expires_at > $5
		WHERE k.key_id=$1 AND k.device_id_hash=$2)`,
		request.KeyID, deviceHash[:], request.Subject, request.HostNodeID, b.now()).Scan(&registered)
	return registered, err
}

// Recheck after all potentially blocking row locks and immediately before
// commit. Queueing behind another transaction cannot extend a proof's lifetime.
// A zero subjectExpiresAt has no subject deadline; a nil entitlement means the
// operation presents no subscription.
func (b *Broker) checkProofFreshness(ctx context.Context, tx pgx.Tx, proof ApprovalAttestation, check AppCheckProof, subjectExpiresAt time.Time, entitlement *entitlementRecord) error {
	now := b.now().UTC()
	if !now.Before(check.ExpiresAt) ||
		(!subjectExpiresAt.IsZero() && !now.Before(subjectExpiresAt)) ||
		(entitlement != nil && !entitlement.active(now)) {
		return ErrAttestationInvalid
	}
	nonce, err := decodeChallenge(proof.Challenge)
	if err != nil {
		return err
	}
	nonceHash := sha256.Sum256(nonce[:])
	var fresh bool
	err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM pairing_attestation_challenges WHERE nonce_hash=$1 AND consumed_at IS NOT NULL AND expires_at > $2)", nonceHash[:], now).Scan(&fresh)
	if err != nil {
		return err
	}
	if !fresh {
		return ErrAttestationInvalid
	}
	return nil
}
