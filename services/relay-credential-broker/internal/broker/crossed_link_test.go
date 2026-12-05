package broker

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/testdatabase"
)

// Two crossed transfers (A's subscription to B, B's to A) used to deadlock:
// each locked its target grant, then the holder grant to revoke it. With the
// binding lock taken first, one wins and the other sees its grant revoked.
func TestCrossedSubscriptionTransfersDoNotDeadlock(t *testing.T) {
	pool := testdatabase.Open(t)
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	ctx := context.Background()
	const grantA, grantB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	for _, statement := range []string{`
        INSERT INTO grants (id, host_node_id, created_at) VALUES
            ('` + grantA + `', repeat('a', 64), $1), ('` + grantB + `', repeat('b', 64), $1)`, `
        INSERT INTO app_store_entitlements (app_transaction_id, environment, status, source_signed_at, last_verified_at, updated_at)
            VALUES ('identity-a', 'Sandbox', 'expired', $1, $1, $1), ('identity-b', 'Sandbox', 'expired', $1, $1, $1)`, `
        INSERT INTO grant_entitlements (grant_id, app_transaction_id, fence_at, bound_at) VALUES
            ('` + grantA + `', 'identity-a', $1, $1), ('` + grantB + `', 'identity-b', $1, $1)`,
	} {
		if _, err := pool.Exec(ctx, statement, now); err != nil {
			t.Fatal(err)
		}
	}
	transfers := []struct{ target, identity string }{{grantA, "identity-b"}, {grantB, "identity-a"}}
	errs := make([]error, len(transfers))
	var start, done sync.WaitGroup
	start.Add(1)
	for index, transfer := range transfers {
		done.Add(1)
		go func() {
			defer done.Done()
			start.Wait()
			errs[index] = func() error {
				tx, err := pool.Begin(ctx)
				if err != nil {
					return err
				}
				defer rollback(tx)
				// The order LinkSubscription and ApprovePairingClaim use.
				if err := lockSubscriptionBindings(ctx, tx); err != nil {
					return err
				}
				grant, err := lockGrant(ctx, tx, transfer.target)
				if err != nil {
					return err
				}
				if grant.RevokedAt.Valid {
					return ErrGrantRevoked
				}
				if err := linkSubscription(ctx, tx, transfer.target, transfer.identity, now.Add(time.Minute), now); err != nil {
					return err
				}
				return tx.Commit(ctx)
			}()
		}()
	}
	start.Done()
	done.Wait()
	succeeded, revoked := 0, 0
	for _, err := range errs {
		switch {
		case err == nil:
			succeeded++
		case errors.Is(err, ErrGrantRevoked):
			revoked++
		default:
			t.Fatalf("transfer error = %v, want nil or %v", err, ErrGrantRevoked)
		}
	}
	if succeeded != 1 || revoked != 1 {
		t.Fatalf("transfers: %d succeeded, %d saw a revoked grant; want 1 and 1", succeeded, revoked)
	}
	var revokedGrants int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM grants WHERE revoked_at IS NOT NULL`).Scan(&revokedGrants); err != nil {
		t.Fatal(err)
	}
	if revokedGrants != 1 {
		t.Fatalf("revoked grants = %d, want 1", revokedGrants)
	}
}
