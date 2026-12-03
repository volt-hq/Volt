package broker

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appattest"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
)

// SubscriptionLink reports the payer state of a grant after a link.
type SubscriptionLink struct {
	SubscriptionState string    `json:"subscriptionState"`
	EntitledUntil     time.Time `json:"entitledUntil"`
}

// CreateLinkChallenge issues a single-use link challenge to the paired app
// endpoint that owns refreshToken. Linking needs credential authority, not an
// active subscription on the grant: it is how a lapsed grant gets a new payer.
func (b *Broker) CreateLinkChallenge(ctx context.Context, refreshToken string, request appattest.Request, appCheck AppCheckProof) (AttestationChallenge, error) {
	if request.Validate() != nil || !request.HasSubscriptionProof() || request.Issuer != b.config.CredentialIssuer ||
		!appCheck.ReplayProtected || appCheck.JTIHash == (SecretHash{}) || strings.TrimSpace(appCheck.AppID) == "" {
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
	if _, err := b.lockLinkingEndpoint(ctx, tx, refreshToken, request, now); err != nil {
		if errors.Is(err, ErrRefreshExpired) {
			if commitErr := tx.Commit(ctx); commitErr != nil {
				return AttestationChallenge{}, fmt.Errorf("commit endpoint expiry: %w", commitErr)
			}
		}
		return AttestationChallenge{}, err
	}
	var registered bool
	if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM pairing_attestation_keys WHERE key_id = $1)", request.KeyID).Scan(&registered); err != nil {
		return AttestationChallenge{}, err
	}
	if !registered {
		return AttestationChallenge{}, ErrAttestationInvalid
	}
	if err = b.reserveChallengeCapacity(ctx, tx, now); err != nil {
		return AttestationChallenge{}, err
	}
	challenge, err := insertAttestationChallenge(ctx, tx, request, "link", appCheck, now, now.Add(attestationChallengeTTL))
	if err != nil {
		return AttestationChallenge{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return AttestationChallenge{}, err
	}
	challenge.KeyRegistered = true
	return challenge, nil
}

// LinkSubscription makes the presented subscription the payer of the grant
// that the authenticated app endpoint belongs to. The phone proves a genuine
// installation, a fresh request-bound App Attest assertion, and a Volt Pro
// transaction whose current Apple status is active. The challenge's issuance
// is the transfer fence, so the newest link wins.
func (b *Broker) LinkSubscription(ctx context.Context, refreshToken string, appCheck AppCheckProof, device appstore.Device, subscription appstore.Entitlement, proof ApprovalAttestation) (SubscriptionLink, error) {
	if strings.TrimSpace(appCheck.AppID) == "" || !appCheck.ReplayProtected || appCheck.JTIHash == (SecretHash{}) {
		return SubscriptionLink{}, ErrAppCheckInvalid
	}
	if proof.Request.SubscriptionProofHash != subscription.ProofHash || !proof.Request.HasSubscriptionProof() {
		return SubscriptionLink{}, &attestationRejection{reason: "link_request", cause: ErrAttestationInvalid}
	}
	now := b.now().UTC()
	if !now.Before(appCheck.ExpiresAt) {
		return SubscriptionLink{}, ErrAppCheckInvalid
	}
	if !subscription.Active(now) {
		return SubscriptionLink{}, ErrSubscriptionRequired
	}
	tx, err := b.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return SubscriptionLink{}, fmt.Errorf("begin subscription link: %w", err)
	}
	defer rollback(tx)
	if err := lockSubscriptionBindings(ctx, tx); err != nil {
		return SubscriptionLink{}, err
	}
	if err := consumeAppCheck(ctx, tx, appCheck, now); err != nil {
		return SubscriptionLink{}, err
	}
	// Lock order matches approval: entitlement, attestation key, then grant.
	current, err := upsertAndLockEntitlement(ctx, tx, subscription, now)
	if err != nil {
		return SubscriptionLink{}, err
	}
	if !current.active(now) {
		return SubscriptionLink{}, ErrSubscriptionRequired
	}
	if err := b.consumeAssertion(ctx, tx, "link", device, appCheck, proof, now); err != nil {
		return SubscriptionLink{}, err
	}
	endpoint, err := b.lockLinkingEndpoint(ctx, tx, refreshToken, proof.Request, now)
	if err != nil {
		return SubscriptionLink{}, err
	}
	issuedAt, err := linkChallengeIssuedAt(ctx, tx, proof.Challenge)
	if err != nil {
		return SubscriptionLink{}, err
	}
	if err := linkSubscription(ctx, tx, endpoint.GrantID, current.AppTransactionID, issuedAt, now); err != nil {
		return SubscriptionLink{}, err
	}
	if err := b.checkProofFreshness(ctx, tx, proof, appCheck, time.Time{}, &current); err != nil {
		return SubscriptionLink{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return SubscriptionLink{}, fmt.Errorf("commit subscription link: %w", err)
	}
	return SubscriptionLink{SubscriptionState: "active", EntitledUntil: current.EntitledUntil.Time.UTC()}, nil
}

// lockLinkingEndpoint authenticates an unrevoked, unexpired app endpoint and
// checks that the signed request names it, its node, its refresh secret and
// its daemon.
func (b *Broker) lockLinkingEndpoint(ctx context.Context, tx pgx.Tx, refreshToken string, request appattest.Request, now time.Time) (endpointRecord, error) {
	grant, endpoint, host, err := b.lockEndpointForRefresh(ctx, tx, refreshToken)
	if err != nil {
		return endpointRecord{}, err
	}
	if endpoint.Kind != "app" {
		return endpointRecord{}, ErrEndpointForbidden
	}
	if err := b.requireActiveEndpoint(ctx, tx, grant, endpoint, host, now, true); err != nil {
		return endpointRecord{}, err
	}
	refreshHash := sha256.Sum256([]byte(refreshToken))
	if request.Subject != endpoint.ID || request.AppNodeID != endpoint.NodeID ||
		request.HostNodeID != host.NodeID || request.RefreshHash != refreshHash {
		return endpointRecord{}, &attestationRejection{reason: "link_request", cause: ErrAttestationInvalid}
	}
	return endpoint, nil
}

func linkChallengeIssuedAt(ctx context.Context, tx pgx.Tx, challenge string) (time.Time, error) {
	nonce, err := decodeChallenge(challenge)
	if err != nil {
		return time.Time{}, err
	}
	nonceHash := sha256.Sum256(nonce[:])
	var issuedAt time.Time
	if err := tx.QueryRow(ctx, `
		SELECT issued_at FROM pairing_attestation_challenges
		WHERE nonce_hash = $1 AND purpose = 'link' AND consumed_at IS NOT NULL
	`, nonceHash[:]).Scan(&issuedAt); err != nil {
		return time.Time{}, ErrAttestationInvalid
	}
	return issuedAt, nil
}
