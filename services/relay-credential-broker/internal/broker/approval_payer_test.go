package broker

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/appstore"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/testdatabase"
)

// A phone that links no active subscription cannot pair with a lapsed
// computer: the daemon's exchange needs an active payer, so the approval would
// leave a phone endpoint the daemon can never confirm.
func TestLapsedGrantPairingRequiresActiveSubscription(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	hostRefresh := postgresTestSecret("vrr_", 111)
	first := reapprovalBootstrap(t, service, now, hostRefresh, strings.Repeat("f", 64), postgresTestSecret("vrr_", 112))
	expireTestSubscription(t, service, now, "subscription-1004", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee")
	endpoints := testdatabase.Count(t, pool, "endpoints")

	now = now.Add(time.Minute)
	claimSecret := postgresTestSecret("vpc_", 113)
	claim, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash(claimSecret))
	if err != nil {
		t.Fatalf("claim on lapsed grant: %v", err)
	}
	inactive := expiredTestEntitlement(now, "subscription-other-lapsed")
	for index, subscription := range []*appstore.Entitlement{nil, &inactive} {
		if _, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
			postgresTestAppCheck(now, "lapsed-"+string(rune('a'+index))), subscription,
			strings.Repeat("e", 64), postgresTestHash(postgresTestSecret("vrr_", 114))); !errors.Is(err, ErrSubscriptionRequired) {
			t.Fatalf("approval %d on lapsed grant = %v, want %v", index, err, ErrSubscriptionRequired)
		}
	}
	if got := testdatabase.Count(t, pool, "endpoints"); got != endpoints {
		t.Fatalf("endpoints = %d, want %d", got, endpoints)
	}
	if _, err := service.ExchangePairingClaim(ctx, claim.ClaimID, claimSecret); !errors.Is(err, ErrClaimPending) {
		t.Fatalf("exchange after rejected approvals = %v, want %v", err, ErrClaimPending)
	}

	// An active subscription relinks the grant, and the daemon completes pairing.
	renewed := postgresTestEntitlement(now, "subscription-renewed")
	approval, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
		postgresTestAppCheck(now, "lapsed-renewed"), &renewed, strings.Repeat("e", 64),
		postgresTestHash(postgresTestSecret("vrr_", 114)))
	if err != nil {
		t.Fatalf("approval with active subscription: %v", err)
	}
	exchange, err := service.ExchangePairingClaim(ctx, claim.ClaimID, claimSecret)
	if err != nil {
		t.Fatalf("exchange after relink: %v", err)
	}
	if exchange.GrantID != first.GrantID || exchange.AppEndpointID != approval.EndpointID {
		t.Fatalf("exchange = %+v, want grant %s and app endpoint %s", exchange, first.GrantID, approval.EndpointID)
	}
}

// An approval retry issues a fresh relay JWT, so it needs an active payer.
func TestApprovalRetryRequiresActivePayer(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service := newPostgresBroker(t, pool, &now)
	ctx := context.Background()
	hostRefresh := postgresTestSecret("vrr_", 121)
	reapprovalBootstrap(t, service, now, hostRefresh, strings.Repeat("f", 64), postgresTestSecret("vrr_", 122))

	now = now.Add(time.Minute)
	claim, err := service.CreatePairingClaimForGrant(ctx, hostRefresh, postgresTestHash("claim-retry"))
	if err != nil {
		t.Fatal(err)
	}
	node := strings.Repeat("c", 64)
	appRefresh := postgresTestHash(postgresTestSecret("vrr_", 123))
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
		postgresTestAppCheck(now, "retry-first"), nil, node, appRefresh); err != nil {
		t.Fatalf("approval with active payer: %v", err)
	}
	expireTestSubscription(t, service, now, "subscription-1004", "ffffffff-ffff-4fff-8fff-ffffffffffff")
	if _, err := approvePostgresTestClaimPresenting(t, service, ctx, claim.ClaimID,
		postgresTestAppCheck(now, "retry-lapsed"), nil, node, appRefresh); !errors.Is(err, ErrSubscriptionRequired) {
		t.Fatalf("retry after payer lapsed = %v, want %v", err, ErrSubscriptionRequired)
	}
}
