package broker

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/testdatabase"
)

// Pairing authorizes devices; only a new daemon grant needs a payer.
func TestBootstrapPairingRequiresActiveSubscription(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	inactive := expiredTestEntitlement(now, "subscription-lapsed")
	for name, subscription := range map[string]*appstore.Entitlement{
		"no subscription":       nil,
		"inactive subscription": &inactive,
	} {
		t.Run(name, func(t *testing.T) {
			claim, err := service.CreateBootstrapPairingClaim(ctx, strings.Repeat("a", 64),
				postgresTestHash("claim-"+name), postgresTestHash("host-"+name))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
				postgresTestAppCheck(now, name), subscription, strings.Repeat("b", 64),
				postgresTestHash("app-"+name)); !errors.Is(err, ErrSubscriptionRequired) {
				t.Fatalf("bootstrap approval error = %v, want %v", err, ErrSubscriptionRequired)
			}
		})
	}
	if got := testdatabase.Count(t, pool, "grants"); got != 0 {
		t.Fatalf("grants = %d, want 0", got)
	}
}

func TestExistingGrantPairingWithoutActiveSubscriptionKeepsPayer(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	hostRefresh := postgresTestSecret("vrr_", 61)
	first := reapprovalBootstrap(t, service, now, hostRefresh, strings.Repeat("f", 64), postgresTestSecret("vrr_", 62))
	lapsed := expiredTestEntitlement(now, "subscription-other-lapsed")
	for index, subscription := range []*appstore.Entitlement{nil, &lapsed} {
		now = now.Add(time.Minute)
		claim, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-unpaid-"+string(rune('a'+index))))
		if err != nil {
			t.Fatal(err)
		}
		appRefresh := postgresTestSecret("vrr_", byte(63+index))
		approval, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
			postgresTestAppCheck(now, "unpaid-"+string(rune('a'+index))), subscription,
			strings.Repeat(string(rune('c'+index)), 64), postgresTestHash(appRefresh))
		if err != nil {
			t.Fatalf("phone %d without an active subscription: %v", index, err)
		}
		if approval.GrantID != first.GrantID {
			t.Fatal("pairing created another grant")
		}
		if payer := grantPayer(t, pool, first.GrantID); payer != "subscription-1004" {
			t.Fatalf("payer = %q, want subscription-1004", payer)
		}
		// The computer's subscription still covers the newly paired phone.
		if _, err := service.RefreshAccessToken(ctx, appRefresh); err != nil {
			t.Fatalf("refresh paired phone: %v", err)
		}
	}
}

// The live failure: a grant bound to a lapsed identity, renewed under another.
func TestExistingGrantPairingWithActiveSubscriptionRelinksLapsedGrant(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	hostRefresh := postgresTestSecret("vrr_", 71)
	first := reapprovalBootstrap(t, service, now, hostRefresh, strings.Repeat("f", 64), postgresTestSecret("vrr_", 72))
	expireTestSubscription(t, service, now, "subscription-1004", "cccccccc-cccc-4ccc-8ccc-cccccccccccc")
	if _, err := service.RefreshAccessToken(ctx, hostRefresh); !errors.Is(err, ErrSubscriptionRequired) {
		t.Fatalf("lapsed host refresh = %v, want %v", err, ErrSubscriptionRequired)
	}

	now = now.Add(time.Minute)
	claim, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-renewed"))
	if err != nil {
		t.Fatal(err)
	}
	renewed := postgresTestEntitlement(now, "subscription-renewed")
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
		postgresTestAppCheck(now, "renewed"), &renewed, strings.Repeat("f", 64),
		postgresTestHash(postgresTestSecret("vrr_", 73))); err != nil {
		t.Fatalf("pairing with the renewed identity: %v", err)
	}
	if payer := grantPayer(t, pool, first.GrantID); payer != "subscription-renewed" {
		t.Fatalf("payer = %q, want subscription-renewed", payer)
	}
	if _, err := service.RefreshAccessToken(ctx, hostRefresh); err != nil {
		t.Fatalf("relinked host refresh: %v", err)
	}
}

func TestStaleFenceDoesNotRelink(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	hostRefresh := postgresTestSecret("vrr_", 81)
	first := reapprovalBootstrap(t, service, now, hostRefresh, strings.Repeat("f", 64), postgresTestSecret("vrr_", 82))

	now = now.Add(time.Minute)
	stale, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-stale"))
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	newer, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-newer"))
	if err != nil {
		t.Fatal(err)
	}
	newerPayer := postgresTestEntitlement(now, "subscription-newer")
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, newer.ClaimID,
		postgresTestAppCheck(now, "newer"), &newerPayer, strings.Repeat("c", 64),
		postgresTestHash(postgresTestSecret("vrr_", 83))); err != nil {
		t.Fatal(err)
	}
	// The older claim still pairs its phone, but cannot take the payer back.
	stalePayer := postgresTestEntitlement(now, "subscription-stale")
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, stale.ClaimID,
		postgresTestAppCheck(now, "stale"), &stalePayer, strings.Repeat("d", 64),
		postgresTestHash(postgresTestSecret("vrr_", 84))); err != nil {
		t.Fatalf("stale claim pairing: %v", err)
	}
	if payer := grantPayer(t, pool, first.GrantID); payer != "subscription-newer" {
		t.Fatalf("payer = %q, want subscription-newer", payer)
	}
}

func TestSupersededLinkLeavesBindingsUntouched(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	ctx := context.Background()
	for _, statement := range []string{`
		INSERT INTO grants (id, host_node_id, created_at) VALUES
			('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', repeat('a', 64), $1),
			('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', repeat('b', 64), $1)`, `
		INSERT INTO app_store_entitlements (app_transaction_id, environment, status, source_signed_at, last_verified_at, updated_at)
			VALUES ('identity-a', 'Sandbox', 'expired', $1, $1, $1), ('identity-b', 'Sandbox', 'expired', $1, $1, $1)`, `
		INSERT INTO grant_entitlements (grant_id, app_transaction_id, fence_at, bound_at) VALUES
			('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'identity-a', $1, $1),
			('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'identity-b', $1::timestamptz + interval '1 hour', $1)`,
	} {
		if _, err := pool.Exec(ctx, statement, now); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer rollback(tx)
	// Grant B holds identity-b with a newer fence than this link.
	if err := linkSubscription(ctx, tx, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "identity-b", now.Add(time.Minute), now); !errors.Is(err, ErrSubscriptionSuperseded) {
		t.Fatalf("link error = %v, want %v", err, ErrSubscriptionSuperseded)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	var revoked bool
	if err := pool.QueryRow(ctx, `SELECT revoked_at IS NOT NULL FROM grants WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'`).Scan(&revoked); err != nil {
		t.Fatal(err)
	}
	if revoked || grantPayer(t, pool, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") != "identity-a" ||
		grantPayer(t, pool, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb") != "identity-b" {
		t.Fatal("superseded link changed a binding")
	}
}

func expiredTestEntitlement(now time.Time, id string) appstore.Entitlement {
	entitlement := postgresTestEntitlement(now, id)
	entitlement.Status = appstore.StatusExpired
	entitlement.EntitledUntil = time.Time{}
	return entitlement
}

func expireTestSubscription(t *testing.T, service *Broker, now time.Time, id, notificationUUID string) {
	t.Helper()
	if err := service.ApplyEntitlementNotification(context.Background(), appstore.Notification{
		UUID:        notificationUUID,
		Entitlement: expiredTestEntitlement(now.Add(time.Second), id),
	}); err != nil {
		t.Fatal(err)
	}
}

func grantPayer(t *testing.T, pool *pgxpool.Pool, grantID string) string {
	t.Helper()
	var payer string
	if err := pool.QueryRow(context.Background(), `
		SELECT app_transaction_id FROM grant_entitlements WHERE grant_id = $1
	`, grantID).Scan(&payer); err != nil {
		t.Fatalf("read payer of %s: %v", grantID, err)
	}
	return payer
}

// Re-presenting the current payer is a binding decision too: its newer fence
// must stop an older claim from replacing the payer afterwards.
func TestSamePayerApprovalAdvancesFence(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	hostRefresh := postgresTestSecret("vrr_", 131)
	first := reapprovalBootstrap(t, service, now, hostRefresh, strings.Repeat("f", 64), postgresTestSecret("vrr_", 132))

	now = now.Add(time.Minute)
	stale, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-older"))
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	newer, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-same-payer"))
	if err != nil {
		t.Fatal(err)
	}
	samePayer := postgresTestEntitlement(now, "subscription-1004")
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, newer.ClaimID,
		postgresTestAppCheck(now, "same-payer"), &samePayer, strings.Repeat("c", 64),
		postgresTestHash(postgresTestSecret("vrr_", 133))); err != nil {
		t.Fatal(err)
	}
	other := postgresTestEntitlement(now, "subscription-older-claim")
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, stale.ClaimID,
		postgresTestAppCheck(now, "older"), &other, strings.Repeat("d", 64),
		postgresTestHash(postgresTestSecret("vrr_", 134))); err != nil {
		t.Fatalf("older claim pairing: %v", err)
	}
	if payer := grantPayer(t, pool, first.GrantID); payer != "subscription-1004" {
		t.Fatalf("payer = %q, want subscription-1004", payer)
	}
}
