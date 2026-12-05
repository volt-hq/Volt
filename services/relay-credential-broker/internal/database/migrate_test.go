package database_test

import (
	"context"
	"sort"
	"testing"

	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/database"
	"github.com/volt-hq/Volt/services/relay-credential-broker/internal/testdatabase"
)

func TestReconciliationMigrationPreservesExistingEntitlementData(t *testing.T) {
	pool := testdatabase.Open(t)
	ctx := context.Background()
	// Restore the pre-0003 shape only inside this disposable test schema, then
	// exercise the real migration runner with an existing bound entitlement.
	if _, err := pool.Exec(ctx, `
		ALTER TABLE app_store_entitlements DROP COLUMN last_reconcile_attempt_at;
		ALTER TABLE endpoints DROP COLUMN attestation_key_id;
		ALTER TABLE grant_entitlements RENAME COLUMN fence_at TO bound_claim_created_at;
		DROP TABLE pairing_attestation_challenges;
		DROP TABLE pairing_attestation_keys;
		DROP INDEX endpoints_one_active_node_per_grant;
		ALTER TABLE endpoints ADD CONSTRAINT endpoints_grant_id_kind_node_id_key
			UNIQUE (grant_id, kind, node_id);
		DELETE FROM schema_migrations WHERE version >= 3;
		INSERT INTO app_store_entitlements (
			app_transaction_id, environment, product_id, subscription_group_id,
			status, entitled_until, source_signed_at, last_verified_at, updated_at
		) VALUES (
			'subscription-migration', 'Sandbox', 'volt-pro', 'group', 'active',
			'2026-09-21T12:00:00Z', '2026-08-21T12:00:00Z',
			'2026-08-21T12:01:00Z', '2026-08-21T12:01:00Z'
		);
		WITH inserted_grant AS (
			INSERT INTO grants (host_node_id, created_at)
			VALUES (repeat('a', 64), '2026-08-21T12:00:00Z') RETURNING id
		)
		INSERT INTO grant_entitlements (grant_id, app_transaction_id, bound_claim_created_at, bound_at)
		SELECT id, 'subscription-migration', '2026-08-21T12:00:00Z', '2026-08-21T12:01:00Z'
		FROM inserted_grant;
	`); err != nil {
		t.Fatal(err)
	}
	const snapshot = `
		SELECT jsonb_build_object(
			'entitlement', to_jsonb(entitlement) - 'last_reconcile_attempt_at',
			'binding', to_jsonb(binding) - 'fence_at' - 'bound_claim_created_at',
			'fence', COALESCE(to_jsonb(binding)->'fence_at', to_jsonb(binding)->'bound_claim_created_at'),
			'grant', to_jsonb(grant_record)
		)::text
		FROM app_store_entitlements AS entitlement
		JOIN grant_entitlements AS binding USING (app_transaction_id)
		JOIN grants AS grant_record ON grant_record.id = binding.grant_id
		WHERE entitlement.app_transaction_id = 'subscription-migration'
	`
	var before string
	if err := pool.QueryRow(ctx, snapshot).Scan(&before); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := database.Migrate(ctx, pool); err != nil {
			t.Fatalf("apply migration attempt %d: %v", i, err)
		}
	}
	var after string
	if err := pool.QueryRow(ctx, snapshot).Scan(&after); err != nil {
		t.Fatal(err)
	}
	if after != before {
		t.Fatalf("migration changed bound entitlement data: before=%s after=%s", before, after)
	}
	var noAttempt bool
	if err := pool.QueryRow(ctx, `
		SELECT last_reconcile_attempt_at IS NULL FROM app_store_entitlements
		WHERE app_transaction_id = 'subscription-migration'
	`).Scan(&noAttempt); err != nil {
		t.Fatal(err)
	}
	if !noAttempt {
		t.Fatal("migration consumed an attempt for an existing entitlement")
	}
	if got := testdatabase.Count(t, pool, "schema_migrations"); got != 7 {
		t.Fatalf("migration count=%d, want 7", got)
	}
}

func TestMigrationsCreateAcceptedSchemaAndAreIdempotent(t *testing.T) {
	pool := testdatabase.Open(t)
	if err := database.Migrate(context.Background(), pool); err != nil {
		t.Fatalf("rerun migrations: %v", err)
	}
	rows, err := pool.Query(context.Background(), `
		SELECT table_name
		FROM information_schema.tables
		WHERE table_schema = current_schema()
		  AND table_name <> 'schema_migrations'
	`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var tables []string
	for rows.Next() {
		var table string
		if err := rows.Scan(&table); err != nil {
			t.Fatal(err)
		}
		tables = append(tables, table)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	sort.Strings(tables)
	expected := []string{
		"app_store_approval_proofs",
		"app_store_entitlements",
		"app_store_notifications",
		"consumed_app_check_tokens",
		"endpoints",
		"grant_entitlements",
		"grants",
		"pairing_attestation_challenges",
		"pairing_attestation_keys",
		"pairing_claims",
	}
	if len(tables) != len(expected) {
		t.Fatalf("tables = %v, want %v", tables, expected)
	}
	for index := range expected {
		if tables[index] != expected[index] {
			t.Fatalf("tables = %v, want %v", tables, expected)
		}
	}
	if got := testdatabase.Count(t, pool, "schema_migrations"); got != 7 {
		t.Fatalf("migration row count = %d, want 7", got)
	}
	if _, err := pool.Exec(context.Background(), `
		INSERT INTO schema_migrations (version, name, checksum)
		VALUES (999, '0999_future.sql', $1)
	`, make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	if err := database.Migrate(context.Background(), pool); err == nil {
		t.Fatal("migration runner accepted a database migrated beyond this binary")
	}
}

func TestEndpointAttestationKeyIndexMigrationUpgradesAppliedSchema(t *testing.T) {
	pool := testdatabase.Open(t)
	ctx := context.Background()
	// A database that applied 0006 before the index existed.
	if _, err := pool.Exec(ctx, `
		DROP INDEX endpoints_attestation_key;
		DELETE FROM schema_migrations WHERE version = 7;
	`); err != nil {
		t.Fatal(err)
	}
	if err := database.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	var indexes int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM pg_indexes
		WHERE schemaname = current_schema() AND indexname = 'endpoints_attestation_key'
	`).Scan(&indexes); err != nil {
		t.Fatal(err)
	}
	if indexes != 1 {
		t.Fatalf("endpoints_attestation_key indexes = %d, want 1", indexes)
	}
}

func TestDeviceOwnedAttestationKeyMigrationKeepsRegisteredKeys(t *testing.T) {
	pool := testdatabase.Open(t)
	ctx := context.Background()
	// Restore the pre-0006 shape, where a key belonged to an App Store identity.
	if _, err := pool.Exec(ctx, `
		ALTER TABLE endpoints DROP COLUMN attestation_key_id;
		DROP INDEX pairing_attestation_challenges_endpoint;
		ALTER TABLE pairing_attestation_challenges DROP CONSTRAINT pairing_attestation_challenges_subject_check;
		ALTER TABLE pairing_attestation_challenges DROP COLUMN endpoint_id, DROP COLUMN issued_at;
		ALTER TABLE pairing_attestation_challenges ALTER COLUMN claim_id SET NOT NULL;
		ALTER TABLE pairing_attestation_challenges ADD CONSTRAINT pairing_attestation_challenges_purpose_check
			CHECK (purpose IN ('register', 'approve'));
		ALTER TABLE pairing_attestation_keys ADD COLUMN app_transaction_id text NOT NULL
			REFERENCES app_store_entitlements(app_transaction_id) ON DELETE CASCADE;
		ALTER TABLE grant_entitlements RENAME COLUMN fence_at TO bound_claim_created_at;
		DELETE FROM schema_migrations WHERE version IN (6, 7);
		INSERT INTO app_store_entitlements (
			app_transaction_id, environment, status, source_signed_at, last_verified_at, updated_at
		) VALUES ('subscription-key', 'Sandbox', 'expired', now(), now(), now());
		INSERT INTO pairing_attestation_keys (
			key_id, public_key, registration_hash, app_transaction_id, device_id_hash, assertion_counter, created_at, last_used_at
		) VALUES (repeat('k', 44), decode(repeat('04', 65), 'hex'), decode(repeat('05', 32), 'hex'),
			'subscription-key', decode(repeat('06', 32), 'hex'), 7, now(), now());
	`); err != nil {
		t.Fatal(err)
	}
	if err := database.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	var counter int64
	if err := pool.QueryRow(ctx, `SELECT assertion_counter FROM pairing_attestation_keys WHERE key_id = repeat('k', 44)`).Scan(&counter); err != nil {
		t.Fatal(err)
	}
	if counter != 7 {
		t.Fatalf("assertion counter = %d, want 7", counter)
	}
	// Deleting the identity that paid at registration no longer removes the device's key.
	if _, err := pool.Exec(ctx, `DELETE FROM app_store_entitlements WHERE app_transaction_id = 'subscription-key'`); err != nil {
		t.Fatal(err)
	}
	var keys int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM pairing_attestation_keys`).Scan(&keys); err != nil {
		t.Fatal(err)
	}
	if keys != 1 {
		t.Fatalf("keys = %d, want 1", keys)
	}
	// A link challenge must name an endpoint, never a claim.
	if _, err := pool.Exec(ctx, `
		INSERT INTO pairing_attestation_challenges
			(nonce_hash, purpose, key_id, request_hash, app_check_jti_hash, expires_at)
		VALUES (decode(repeat('07', 32), 'hex'), 'link', repeat('k', 44),
			decode(repeat('08', 32), 'hex'), decode(repeat('09', 32), 'hex'), now() + interval '1 minute')
	`); err == nil {
		t.Fatal("link challenge without an endpoint was accepted")
	}
}
