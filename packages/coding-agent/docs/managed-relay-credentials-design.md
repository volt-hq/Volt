# Managed relay credentials production design

- Status: Accepted; PostgreSQL broker, Firebase and App Store verification, Cloud KMS signing, and normal daemon/iOS clients implemented
- Workspaces: `Volt` broker/daemon/relay integration and `volt-app` iOS client
- Broker: `services/relay-credential-broker`

## Decision

Volt will keep the managed relay credential system account-free and operate it as one control-plane service:

```text
iOS / voltd
    -> HTTPS edge
    -> one stateless Go credential broker
    -> one Cloud SQL PostgreSQL database
    -> one Cloud KMS Ed25519 signing key ring
    -> App Store Server API and signed V2 notifications

Iroh relays verify short-lived JWTs locally from a deployment-managed public key set. The broker, not StoreKit UI state, authorizes Volt-operated relay use.
```

Managed deployment authority is an exact pair, not a shared Volt-wide broker allowlist:

| Deployment | Exact relay set | Exact broker origin / JWT issuer |
| --- | --- | --- |
| Production | `https://iroh-relay-us-central.volt-cli.dev` | `https://credentials.volt-cli.dev` |
| Canary | `https://iroh-relay-us-central-canary.volt-cli.dev` | `https://credentials-canary.volt-cli.dev` |

Built-in clients reject a production/canary cross-binding or any other explicit broker origin. A custom relay set has no managed broker authority and remains self-managed. Both authority pairs are separately deployed as of 2026-08-23; managed credential client code remains unreleased until the normal product release workflow completes.

The production design deliberately does not add Volt accounts, OAuth, Redis, queues, token introspection, per-relay broker calls, or separate pairing, refresh, and signing services. Apple `appTransactionID` supplies a stable app-scoped customer identity, and AppTransaction device verification proves that the submitted JWS belongs to the requesting device.

The protocol is replaced in place before production. There are no users and no compatibility path is required for the POC exchange files or Debug-only canary bootstrap.

## Goals

1. A phone and daemon receive separate credentials bound to their persistent Iroh endpoint node IDs.
2. The broker never stores a plaintext refresh or pairing secret.
3. Approval replay protection and credential state are atomic across every broker replica.
4. Clients can refresh, restart, and revoke without changing their Iroh endpoint identity.
5. Relays remain available without a live broker request in the connection path.
6. One subscription can move managed access between daemon identities without leaving concurrent refresh authority behind.

## Security invariants

- The relay requires JWT `sub` to equal the endpoint ID proven by the Iroh handshake.
- Host and app endpoints never share refresh authority.
- The host relay token is never serialized into an app-facing pairing ticket.
- Refresh and claim tokens are random 256-bit prefixed values. PostgreSQL stores only SHA-256 hashes of the complete prefixed token.
- App approval requires a valid allowlisted Firebase App Check limited-use token plus an independently verified Apple AppTransaction JWS and device digest.
- The broker trusts only reviewed Apple roots, validates Apple's certificate OIDs and ES256 signature, accepts a verified cached device-bound AppTransaction as installation identity, requires a fresh request-bound App Attest assertion, and re-queries current subscription status from a fixed Apple API origin.
- App Attest challenge consumption and monotonic counter update, App Check `jti` consumption, entitlement binding, old-grant revocation, and endpoint creation commit in the same database transaction as approval.
- Credential-bearing HTTP requests require HTTPS, reject redirects, bound request and response sizes, and never place secrets in URLs or logs.
- Revocation stops future refreshes. Already issued access JWTs remain valid only through the short access-token TTL.
- Relay key rotation always has an overlap period in which both active and retiring public keys are accepted.

## Simplifying decisions

### Stable refresh secrets in v1

Refresh secrets do not rotate on every access-token refresh. A successful refresh extends a 90-day inactivity expiry while retaining the same secret. A device that has not refreshed for 90 days must pair again.

This avoids successor-token delivery, crash journals, token-family reuse detection, and ambiguous client promotion. The tradeoff is that the broker cannot detect copied refresh-secret reuse. That risk is bounded because a refresh secret can mint access JWTs only for its recorded node ID, and the relay separately requires possession of that node's Iroh private key. A copied refresh secret can still cause denial of service through revocation, so it remains a protected credential.

Per-use rotation is a later hardening option only if the threat model requires copied-refresh detection. It must not be partially added without an idempotent successor protocol and durable client journal.

### Client-generated secrets

The daemon generates and durably stores its claim and refresh secrets before creating a bootstrap claim. The app generates and stores its candidate refresh secret in this-device-only Keychain before approval. Requests send hashes; responses never deliver plaintext refresh secrets.

The app's refresh secret also supplies retry identity, replacing the POC's separate `deliverySecret` and server-generated refresh response.

### One daemon identity grant

A grant represents one persistent daemon identity, not one pairing attempt or software installation event. It has exactly one host endpoint and zero or more app endpoints. Daemon restart, Volt upgrade, workspace changes, and movement of preserved daemon state retain the grant; deleting the daemon identity/credential state creates a new grant.

- Initial enrollment creates the grant, host endpoint, and first app endpoint atomically.
- Later pairings authenticate claim creation with the existing host refresh secret and add only another app endpoint.
- App Forget revokes that app endpoint.
- The host can revoke one app endpoint without affecting its peers.
- Host or operator grant revocation cascades to every endpoint in the grant.
- Loss of the daemon endpoint identity creates a new grant; no recovery or merge path is provided.

This matches the daemon's single persistent Iroh endpoint and single active managed host credential.

### One active daemon per App Store identity

A verified Apple `appTransactionID` may bind to one non-revoked daemon grant, and each grant has at most one payer. The payer is the App Store identity that owns the Volt Pro subscription, proven by the device-signed Volt Pro `Transaction`; it is not inferred from the account that installed the app (`AppTransaction`), which Apple lets differ after an App Store account switch.

Linking a subscription is separate from pairing a device. Pairing authorizes a phone; only a bootstrap claim, which creates a grant, requires an active subscription. A later pairing with no subscription, or an inactive one, adds the phone and leaves the payer unchanged, but only while that payer is active: approval returns a relay JWT and the daemon's exchange requires an active payer, so a computer whose payer lapsed pairs only a phone that presents an active subscription. An active subscription presented at approval, or through [Link subscription](#link-subscription) by an already paired phone, becomes the grant's payer: it replaces the grant's previous payer whatever that payer's status, and revokes any other grant that held the identity, with every host/app endpoint. The newest fence wins: claim creation time for approval, challenge issuance time for a link. A binding made with a later fence, on the identity or on the grant, supersedes an older request, and re-presenting the current payer records its newer fence too, so a delayed App Store lookup cannot take authority back. A superseded existing-grant approval still pairs its phone if the current payer is active. Existing access JWTs remain usable only until their short expiry.

A subscription cancellation remains entitled through its paid expiration, and billing grace remains entitled through Apple's grace date. Billing retry without grace, expiry, refund, or revocation stops new JWT issuance. The broker retains the current daemon's refresh hashes while a subscription is merely inactive so signed renewal notifications can restore access without pairing again; grant transfer is the operation that revokes old keys.

## PostgreSQL schema

PostgreSQL is the only durable application store. Entitlement and notification state live beside the existing credential tables.

### `grants`

| Column | Contract |
| --- | --- |
| `id` | UUID primary key generated by PostgreSQL |
| `host_node_id` | Canonical 64-character lowercase Iroh node ID |
| `created_at` | Creation timestamp |
| `revoked_at` | Nullable grant-wide revocation timestamp |

Multiple historical grants may have the same host node ID. This avoids public bootstrap claim squatting becoming a uniqueness denial of service. Only a grant whose host refresh secret is held by the real daemon remains useful.

### `endpoints`

| Column | Contract |
| --- | --- |
| `id` | UUID primary key |
| `grant_id` | Foreign key to `grants` |
| `kind` | `host` or `app` |
| `node_id` | Canonical endpoint Iroh node ID |
| `refresh_token_hash` | 32-byte SHA-256 digest, globally unique |
| `refresh_inactive_expires_at` | Server-authoritative sliding inactivity expiry |
| `last_refreshed_at` | Nullable refresh throttle timestamp |
| `created_at` | Creation timestamp |
| `revoked_at` | Nullable endpoint revocation timestamp |

Constraints:

- unique `(grant_id, kind, node_id)` among active (unrevoked) endpoints, through a partial unique index;
- at most one `host` endpoint per grant through a partial unique index;
- unique `refresh_token_hash`;
- revoked or expired endpoints remain as tombstones for a bounded retention period rather than being immediately deleted.

### `pairing_claims`

| Column | Contract |
| --- | --- |
| `id` | Random public claim identifier primary key |
| `claim_secret_hash` | 32-byte SHA-256 digest |
| `host_node_id` | Host identity frozen into the reviewed pairing ticket |
| `grant_id` | Existing grant for an authenticated later pairing; nullable for bootstrap |
| `bootstrap_host_refresh_hash` | Initial host refresh hash; bootstrap only |
| `approved_app_endpoint_id` | Nullable endpoint created by approval |
| `created_at` | Creation timestamp |
| `expires_at` | Hard claim expiry, at most 30 minutes |
| `approved_at` | Nullable approval timestamp |
| `exchanged_at` | Nullable host-observation timestamp |

Expired claims are deleted after a short operational retention window. A bootstrap host refresh hash is promoted into an endpoint only in the successful approval transaction.

### `consumed_app_check_tokens`

| Column | Contract |
| --- | --- |
| `jti_hash` | SHA-256 digest primary key |
| `expires_at` | Verified App Check expiry |
| `consumed_at` | Approval transaction timestamp |

The primary key is the global replay barrier. Rows can be pruned after `expires_at` plus clock skew.

### App Store entitlement tables

`app_store_entitlements` stores one bounded record per Apple `appTransactionID`: environment, configured product/group, normalized status, effective entitlement expiry, Apple source signed time, verification time, and nullable `last_reconcile_attempt_at`. The attempt timestamp is reserved durably before refresh-triggered Apple I/O; failures do not change verification time, and entitlement upserts or grant transfers do not reset the attempt cooldown. `grant_entitlements` has a unique subscription identity and one grant primary key, making one active daemon the database-enforced policy; `fence_at` records the claim creation or link challenge issuance that made or last confirmed the binding. `app_store_approval_proofs` retains historical consumption records for privacy operations; new approvals do not use that table. `pairing_attestation_keys` stores an immutable Apple-attested public key, registration-object digest, device-ID digest and monotonically increasing assertion counter. A key belongs to the device that registered it, not to an App Store identity; `endpoints.attestation_key_id` records the key that approved each app endpoint. Because registration needs no subscription, a device may hold at most four keys, and each registration first deletes keys that no endpoint references and that have been idle (no registration or assertion) for 24 hours. A deleted key cannot return, since Apple attests a key once and every attestation binds a fresh challenge; the app attests a replacement when the broker reports its key unregistered. A key that approved an endpoint stays registered until that endpoint's tombstone is deleted, so its phone can still link a subscription. `pairing_attestation_challenges` stores nonce and request hashes, key ID, purpose, the claim ID (register, approve) or app endpoint ID and issuance time (link), App Check token identity, expiry and consumption time. `app_store_notifications` deduplicates signed V2 notifications by UUID for a bounded retention period. No compact JWS, device verification ID, Apple API token, or receipt body is persisted.

### What is not stored

PostgreSQL never stores plaintext refresh tokens, claim secrets, Iroh private keys, JWT signing private keys, App Store API private keys, compact Apple JWS values, access JWTs, request bodies, IP addresses, or metrics.

## HTTP protocol

All responses use bounded JSON with stable machine-readable error codes. Secrets appear only in authorization headers or request-body hashes, never in paths or query strings.

### Create bootstrap claim

`POST /v1/pairing-claims`

Unauthenticated but edge-rate-limited body:

```json
{
  "hostNodeId": "<node-id>",
  "claimSecretHash": "<base64url-sha256>",
  "hostRefreshTokenHash": "<base64url-sha256>"
}
```

Returns `claimId` and `expiresAt`. The daemon includes this one-time object in the reviewed pairing payload and retains both plaintext secrets locally:

```json
{
  "relayCredentialClaim": {
    "claimId": "<public-claim-id>",
    "serviceUrl": "https://credentials-canary.volt-cli.dev"
  }
}
```

The example is for the canary relay set. The service origin is deployment metadata constrained by the exact relay-to-broker pair above, not ticket-provided authority. iOS accepts only the broker origin paired with the selected built-in relay set (plus the exact local Debug POC origin for local testing); sanitized reconnect tickets remove the complete claim object.

### Create claim for an existing grant

`POST /v1/pairing-claims`

Authenticated with the existing host refresh secret. The broker derives the grant and host node ID from the endpoint record. The body contains only `claimSecretHash`. No new host endpoint or host refresh secret is created. Claim creation needs credential authority, not an active subscription: a daemon whose payer lapsed can still pair a phone that presents a new one.

### Approve claim

`POST /v1/pairing-claims/{claimId}/approve`

Requires exactly one limited-use Firebase App Check token and a registered App Attest key. Body:

```json
{
  "hostNodeId": "<confirmed-host-node-id>",
  "keyId": "<base64-App-Attest-key-id>",
  "bundleVersion": "<CFBundleVersion>",
  "challenge": "<base64url-32-byte-nonce>",
  "assertion": "<base64-App-Attest-assertion>",
  "appNodeId": "<node-id>",
  "appRefreshTokenHash": "<base64url-sha256>",
  "signedAppTransaction": "<compact-Apple-JWS>",
  "appStoreDeviceVerificationId": "<device-UUID>",
  "signedSubscriptionTransaction": "<optional-device-signed-Volt-Pro-Transaction-JWS>"
}
```

Before mutation, the broker verifies the AppTransaction's Apple chain, signature, exact app/environment, receipt signed time and SHA-384 device digest. That proves a genuine installation on this device and contacts no Apple API. When `signedSubscriptionTransaction` is present, the broker verifies its chain and signature, bundle, the installation's environment, configured Volt Pro product and subscription group, `PURCHASED` ownership, and its device digest for the same device, then queries Get All Subscription Statuses for the `appTransactionId` the transaction names. The approval transaction:

1. inserts the verified App Check `jti` hash;
2. when a subscription is presented, upserts and locks its Apple entitlement without allowing an older signed or earlier-started verification to replace newer state;
3. locks and validates the unexpired claim;
4. locks the registered App Attest key, verifies its immutable device owner, consumes the exact request-bound challenge, verifies the assertion signature and any signed app/build metadata, and advances its counter;
5. for bootstrap, requires an active subscription, then creates the grant and host endpoint;
6. when the subscription is active, links it as the grant's payer under the fence rules above; a bootstrap claim superseded by a newer link fails, an existing-grant approval keeps the current payer; an existing-grant approval that links no subscription requires the current payer to be active, as does an exact retry;
7. creates the app endpoint, revoking any earlier active endpoint for the same node in the grant so a phone can pair with the same computer again, or accepts an exact retry with the same node and refresh hash;
8. rechecks challenge, claim, token and any linking entitlement's expiry after blocking locks, then records approval.

A reused App Check `jti` fails the entire transaction. A retry after response loss obtains a fresh App Check token, challenge and higher-counter assertion, while retaining the same app node and refresh hash. After commit, KMS signs an app access JWT. If signing fails, committed approval remains retryable and no secret is lost.

The response includes `grantId`, `endpointId`, `hostNodeId`, the app access JWT, and its expiry. The app requires `hostNodeId` to equal the host identity in the confirmed pairing ticket before using or persisting the credential.

### Request-bound installation attestation

The app reads `AppTransaction.shared`. An unavailable or unverified result can
use explicit `refresh()` recovery within the user-initiated pairing action;
already verified installation evidence does not trigger forced authentication.
The broker verifies Apple's App Store signature/chain, signed time, exact
app/environment and device digest. Registering a key needs no subscription;
each device may hold at most four keys, and idle unreferenced keys are pruned.
A presented subscription transaction is checked offline at challenge time; only
approval and linking read its current status from Apple.

Under `/v1/pairing-claims/{claimId}/attestation/`, POST `status` checks whether the
installation's key registration committed, `challenge` accepts purpose
`register` or `approve`, and `register` accepts a base64 attestation and its
challenge. All carry the same approval identity fields and App Check header;
status/challenge omit `assertion` and `challenge`, registration omits `assertion`.
Final `/approve` is the only endpoint that grants credentials.

Each 256-bit random challenge expires within two minutes, bounded by claim and
App Check expiry. Both sides independently hash this ordered, unambiguous
encoding: each field is prefixed by its unsigned 32-bit big-endian byte length,
then all fields are concatenated and SHA-256 hashed:

`volt-pairing-app-attest`, purpose (`register`, `approve` or `link`), exact
broker issuer, subject (claim ID, or app endpoint ID for `link`), confirmed
host node ID, app node ID, raw refresh SHA-256, raw verified AppTransaction
payload SHA-256, raw subscription Transaction payload SHA-256 (an empty field
when no subscription is presented; required for `link`), lowercase device UUID,
canonical padded base64 App Attest key ID, raw SHA-256 of the submitted App
Check token, CFBundleVersion, raw challenge bytes. Text is UTF-8. The app never
signs a broker-supplied opaque hash. Registration, approval and linking use
different purpose domains and separate nonces. App Check is
verified on each request and consumed only with final approval. The database
permits one issued challenge per token identity and purpose; a new attempt
obtains a new limited-use token.

The broker pins the Apple App Attestation Root CA separately from App Store
roots. Registration validates the chain, Apple nonce extension, app RP hash,
production/development AAGUID, credential ID, P-256 key, zero initial counter,
COSE key and any signed extensions. Assertions verify P-256 signatures, app RP
hash, any signed build/category metadata and an increasing counter. Canary
requires production App Attest and Sandbox App Store receipts; production
requires production App Attest and Production receipts. When extensions are
present, require the exact build and category 2 (canary) or 4 (production).
Malformed, partial or incompatible nonempty metadata fails closed.

Apple introduced build/category extensions in iOS 27. The broker also validates
the format without extensions using the same authority, nonce and signature
checks; removing signed extensions breaks these checks. No client-reported OS
version controls verification. Without extensions, CFBundleVersion remains
request-bound but is not independently Apple-attested executable metadata, and
the distribution category is unavailable. The user approved this security
requirement correction after an iOS 26.6 TestFlight registration was rejected
solely for absent metadata. Both formats require real-device acceptance.

The app stores App Attest key state in this-device-only Keychain per broker,
serializes assertion generation through the approval response, and queries
registration status before retrying Apple's one-time attestation API. Only an
interrupted, unregistered App Attest key is replaced. Existing Iroh identities,
relay refresh secrets and saved hosts are preserved. There is no DeviceCheck,
unsigned receipt, cached-assertion or simulator fallback.

Challenge rows are capped at four times `MaxClaims` and pruned after expiry.
Key rows are capped at twice `MaxEndpoints`; counters are never automatically
forgotten to reclaim capacity. Privacy operations fingerprint and remove the
new rows within their explicitly reviewed subject scope. The migration adds
these tables without revoking existing grants or changing credentials.

See the [pairing attestation rollout](https://github.com/volt-hq/Volt/blob/main/services/relay-credential-broker/PAIRING-ATTESTATION.md)
for deployment prerequisites and real TestFlight validation.

### Observe/exchange approved claim

`POST /v1/pairing-claims/{claimId}/exchange`

Authenticated with the daemon-generated claim secret. Returns `202` while pending. After approval it returns the grant and host endpoint identifiers plus a host access JWT. It never returns a refresh secret.

The daemon treats a successful response as the point at which the pre-persisted bootstrap refresh secret becomes active. It durably records the approved app node/endpoint and refuses to consume the Iroh pairing secret from any other node. The claim is optional for pairing, and a ticket carries one only when the daemon can create it: when claim creation fails (broker unavailable, revoked credential, pending reset, or another pending claim) the ticket is issued without a claim. When a node presents the pairing secret before any approval, the daemon makes one exchange attempt at once; if the broker reports the claim still pending, the node pairs for direct connections only and the daemon discards the claim. Any other answer (rate limited, failed) keeps the claim, because the broker has no cancel route and an approval it already accepted must still be exchanged. A paired node can later ask for its own claim (`request_relay_access`), which the daemon binds to that node: once exchanged, the daemon revokes an app endpoint approved by any other node, or the node's earlier endpoints when it re-enrolls. Later-pairing exchange only reports approval and refreshes the existing host access JWT.

### Link subscription

`POST /v1/grant/subscription/challenge`, then `POST /v1/grant/subscription`

Lets a paired phone make its active Volt Pro subscription the payer of the computer it is paired with, for example after renewing under another App Store account. Both requests are authenticated with the phone's app endpoint refresh secret, which must be unrevoked and unexpired, and exactly one limited-use App Check header. The grant's current subscription status does not matter: linking is how a lapsed grant gets a new payer. Body:

```json
{
  "endpointId": "<app-endpoint-id>",
  "hostNodeId": "<grant-host-node-id>",
  "appNodeId": "<app-node-id>",
  "keyId": "<base64-App-Attest-key-id>",
  "bundleVersion": "<CFBundleVersion>",
  "signedAppTransaction": "<compact-Apple-JWS>",
  "appStoreDeviceVerificationId": "<device-UUID>",
  "signedSubscriptionTransaction": "<device-signed-Volt-Pro-Transaction-JWS>",
  "challenge": "<base64url-32-byte-nonce, link only>",
  "assertion": "<base64-App-Attest-assertion, link only>"
}
```

The challenge request checks that the body names the bearer's endpoint, node, refresh secret and daemon, and that the device's App Attest key is registered, then issues a two-minute `link` challenge and records its issuance time. The link request verifies the installation and subscription proofs as for approval and reads current status from Apple. In one transaction it consumes the App Check token, upserts the entitlement, consumes the challenge and a higher-counter assertion from a key owned by the requesting device, and links the subscription under the fence rules in [One active daemon per App Store identity](#one-active-daemon-per-app-store-identity), using the challenge's issuance as the fence. It returns `{subscriptionState, entitledUntil}`.

Errors: `402 subscription_inactive` when Apple reports the proven identity inactive (the payer is unchanged), `409 subscription_pairing_superseded` when a newer binding owns the identity or the grant, `401 refresh_token_invalid`, `410 refresh_token_expired`, `403 endpoint_forbidden` for a host credential, `401 app_attest_invalid` or `app_check_invalid`, and `503 app_store_unavailable`.

### Refresh

`POST /v1/tokens/refresh`

Authenticated with an endpoint refresh secret and an empty body. Before issuance, the broker considers Apple reconciliation due when cached status is inactive or at least as old as the configured freshness interval (default 24 hours). A separate fixed one-hour attempt cooldown applies per Apple `appTransactionID`, shared across endpoints, replicas, and restarts. After authenticated lookup releases its grant/endpoint locks, a standalone atomic database update rechecks current status/freshness and reserves the attempt before Apple I/O. No database lock is held across the external request, and cancellation, Apple failure, or reconciliation-apply failure never refunds an attempt. This bounds missed renewal/refund reconciliation without conflating attempted checks with successful verification.

During cooldown, refresh skips Apple and evaluates cached entitlement state normally. One database transaction locks the endpoint, requires its grant's cached Apple entitlement to be active or in billing grace with a future expiry, applies the minimum JWT refresh interval, extends the 90-day inactivity expiry, and records the refresh. KMS signs the access JWT after commit. Active cached service continues through transient Apple failures; inactive service fails closed. An admitted inactive attempt encountering an Apple outage returns `503` after recording its suspension heartbeat; subsequent cooldown requests return cached `402`. Renewal notifications remain independent of the refresh cooldown and can restore service immediately.

The response contains only the access JWT and access expiry. The refresh secret is unchanged. An inactive subscription returns `402 subscription_inactive` with a `Retry-After` paced by how long the grant's host has been without relay service, measured from its last JWT refresh (or creation, if it never refreshed): 15 seconds during the first day, 5 minutes during the first week, then one hour. A renewal notification restores the cached entitlement immediately, but only the suspended daemon can reconnect its host to the relay, and it learns of the renewal only by retrying; denied retries read cached state, so recently suspended hosts reconnect within seconds while Apple reconciliation keeps its separate one-hour cooldown. The daemon reports its next scheduled refresh in status, and a manual relay access check from `/remote` runs that same refresh early: it joins an in-flight refresh, skips the broker within 5 seconds of the previous attempt, follows the returned `Retry-After`, and cannot bypass the reconciliation cooldown or refresh rate limits. The denied request extends only the unrevoked endpoint/host inactivity deadline as a suspension heartbeat, mints no JWT, and lets the relay remove the expired JWT. Database acceptance is the linearization point: a concurrent transfer that commits later does not invalidate an access JWT already accepted for issuance.

### App Store Server Notifications V2

`POST /v1/app-store/notifications`

The public endpoint accepts only `{ "signedPayload": "<compact-JWS>" }`. It verifies the Apple chain, notification app/environment, and nested transaction before querying current subscription status from Apple. PostgreSQL deduplicates `notificationUUID` and fences status updates by Apple signed time. Signed `TEST` notifications receive `204` without changing entitlement state. Apple retries any transient verification or status-query failure.

### Revoke endpoint

`POST /v1/tokens/revoke`

Authenticated with the endpoint refresh secret and an empty body. It idempotently sets `revoked_at` and returns `204`. Clients remove local relay admission immediately and keep a bounded durable revocation outbox until the broker confirms revocation or reports the endpoint already terminal.

### Host-revoke app endpoint

`POST /v1/grant/endpoints/revoke`

Authenticated with the host refresh secret and body `{ "endpointId": "<app-endpoint-id>" }`. It requires the target to be an app endpoint in the host's grant, idempotently sets its `revoked_at`, and returns `204`. This is the broker counterpart of host-side paired-client revocation.

### Revoke grant

`POST /v1/grant/revoke`

Authenticated with the host refresh secret and an empty body. It idempotently revokes the grant and every host/app endpoint under it, then returns `204`. Operator emergency revocation uses the same database transition through a private administrative path; no unauthenticated grant-wide route exists.

## Client lifecycle

Each client has one managed-credential controller with these durable concepts:

```text
candidate -> active -> revoked locally
                    -> revocation outbox -> remotely revoked
```

There is no pending refresh-token rotation state in v1.

Required behavior:

- Candidate refresh authority is persisted before approval.
- A candidate is promoted only after the expected host authenticates over Iroh.
- Access refresh updates the live relay configuration without replacing the endpoint key.
- An endpoint without a usable credential (none yet, or one that expired) binds its relay transport with an empty relay map, so it never dials the managed relays, which would refuse it on every Iroh redial. Installing a credential adds each relay with `reconnectRelay`, which inserts it into the live map and starts its connection; expiry and revocation remove the relays again.
- A daemon restart falls back to the relay origins in persisted managed authority when no explicit relay configuration is supplied; an explicit origin mismatch still fails closed.
- After a previously-online endpoint loses every connected home relay, a safe native home-relay watcher triggers bounded live relay-map recycling with the current credential without replacing the endpoint key. Native releases with the known watcher runtime crash remain gated off.
- Relay-origin rotation replaces the complete authenticated origin set; retired origins are removed before future refreshes.
- Local Forget always commits even if another revocation remains pending.
- App and daemon revocation outboxes are keyed by endpoint ID rather than represented by one global tombstone; replacing a saved host durably queues the retired endpoint before discarding its refresh authority.
- Normal confirmed pairing, not Debug launch arguments, owns claim approval and credential promotion.

The daemon owns claim creation and exchange directly. The built-in production and canary relay sets resolve only to their exact broker origins above and reject an explicit conflicting origin; custom relay sets remain self-managed with no broker. The normal path has removed `VOLT_IROH_RELAY_CREDENTIAL_FILE`, `VOLT_IROH_RELAY_CREDENTIAL_SERVICE`, and the source-file-removal state used by the old canary bootstrap.

## Signing and relay verification

The broker signs Ed25519 JWTs with Cloud KMS. The KMS resource name for the active key version is deployment configuration, not database state or secret material.

Relays receive a deployment-managed set of accepted public keys and verify JWTs locally. They do not call PostgreSQL, KMS, or the broker for a connection.

Rotation procedure:

1. Create a new disabled or non-active KMS key version and obtain its public key.
2. Deploy the old and new public keys to every relay.
3. Verify relay uptake, then switch the broker's active signing version.
4. Verify already-running endpoints recover from any relay process restart without an endpoint restart, then wait at least access-token TTL plus relay rollout time and clock skew.
5. Remove the retiring key from relays, repeat the live recovery gate, and disable it in KMS.

The broker's JWKS endpoint publishes the same active and retiring public set for inspection. Asymmetric rotation is an explicit operator workflow; no separate key service or automatic rotation controller is introduced.

## Deployment and operations

### Canary

- Cloud Run request-based billing, minimum instances `0`.
- Native Cloud Run HTTPS endpoint.
- Single-zone Cloud SQL `db-f1-micro`, 10-20 GiB SSD, automated backups.
- Software-protected KMS signing key.
- Broker-level request caps and a low Cloud Run maximum-instance limit.
- Expected fixed cost: approximately $10-15/month in `us-central1`.

### Production

- External HTTPS load balancer and Cloud Armor Standard in front of private-ingress Cloud Run.
- Cloud SQL Enterprise regional HA with point-in-time recovery.
- Software-protected KMS key with active/retiring overlap.
- Expected low-traffic fixed cost: approximately $135-160/month in `us-central1`.

Production was admitted with this topology. Since 2026-12-08 it runs without the load balancer and Cloud Armor and on a zonal `db-f1-micro` database, to save cost. The broker README describes [what runs now](https://github.com/volt-hq/Volt/blob/main/services/relay-credential-broker/README.md#production-topology-since-2026-12-08).

Staging remains canary-sized. It does not duplicate production HA infrastructure.

### Canary authority cutover

The canary authority cutover completed on 2026-08-23. `credentials-canary.volt-cli.dev` is certificate-ready, and the broker and relay use that exact issuer with audience `volt-iroh-relay-canary`. Disposable old authority was reset before the switch. Fresh simulator enrollment, App Check approval, broker exchange, exact node-bound JWT claims, explicit refresh, cold reconnect, and grant revocation passed.

Authoritative DNS for `credentials-canary.volt-cli.dev` still maps to the canary Cloud Run service. Cloud Run retains a dormant production-hostname mapping to the canary service as rollback metadata, but authoritative production DNS no longer uses it. A broker revision has one scalar `VOLT_CREDENTIAL_ISSUER` and one scalar `VOLT_CREDENTIAL_AUDIENCE`; it does not select claims by request hostname. Dual issuer/audience operation remains unsupported.

A canary rollback requires both sides of its authority pair: route Cloud Run back to `relay-credential-broker-canary-kms-v2-retry-20260822`, restore the relay's pre-cutover issuer config, restart the relay, and reset credentials created after the rollback point.

### Production authority cutover

The production authority cutover completed on 2026-08-23, with the topology described here. At that time `credentials.volt-cli.dev` was a DNS-only A record for an external managed HTTPS load balancer protected by enforced Cloud Armor host, route, method, and per-IP rate rules. The backend was private-ingress Cloud Run, and its direct `run.app` URL could not bypass the edge.

Production was given a separate Cloud Run service, regional-HA Cloud SQL database with point-in-time recovery, Secret Manager database authority, service account, and software-protected Ed25519 KMS key. A point-in-time restore drill passed before admission. Fresh simulator enrollment then passed explicit identity confirmation, App Check approval, broker exchange, independent node-bound 900-second EdDSA JWT verification, explicit refresh, cold relaunch with fresh authenticated RPC connections, endpoint and grant revocation, revoked-refresh denial, and local cleanup. Final database state was zero active grants and endpoints; post-acceptance backup `1787464174160` completed successfully.

Both managed relays run exact strict-expiry artifact SHA-256 `e7dff08edd35abc7d66244682d3136e2cb4c3288ac455a2b424435646fe3e1ca`, enforce a 900-second maximum token lifetime plus 30-second clock skew, and accept only their deployment-specific issuer, audience, and public key set. The pinned relay suite covers idle and sustained established connections plus blocked writes at expiry.

Production rollback must retain the production database and key authority. DNS rollback to the canary service or restoring the pre-strict relay binary is invalid after production grants exist.

### Minimum abuse controls

- Edge rate limits for claim creation and approval, with stricter budgets than refresh.
- Cloud Run maximum instances and request concurrency.
- Database limits for active claims per host/grant, app endpoints per grant, and refresh frequency per endpoint.
- App Check validation before approval transaction work.
- Global emergency disable and grant-revocation operator procedures.

IP addresses, app IDs, and caller-supplied node IDs are not treated as durable identity or strong scarce principals. Device reputation and fingerprinting are explicitly deferred.

### Minimum monitoring

Emit secret-free counters and latency for:

- requests by route and status class;
- App Check invalid and replayed tokens;
- claim approval conflicts and quota denial;
- refresh denial, expiry, and revocation;
- PostgreSQL and KMS errors;
- active signing `kid`; and
- relay JWT rejection by reason.

Alert only on sustained 5xx responses, database/KMS unavailability, unexpected signing-key state, elevated replay/conflict rates, and exhausted capacity. Logs use 30-day default retention and never include bearer values, request bodies, raw node IDs, or unbounded metric labels.

## Implementation order

1. **Completed:** accept this contract and update the POC protocol/tests to client-generated stable refresh secrets and daemon-identity grants, including host-authorized app revocation.
2. **Completed:** wire durable daemon claim creation/exchange and normal confirmed iOS approval; remove file/Debug bootstrap paths.
3. **Completed:** replace in-memory broker state with PostgreSQL transactions and migrations.
4. **Completed:** replace custom Firebase signature verification with the Firebase Admin Go verifier while retaining PostgreSQL `jti` consumption.
5. **Completed:** add KMS signing and multi-key relay configuration.
6. **Partially completed:** the canary is deployed to Cloud Run and single-zone Cloud SQL, and revocation acceptance passed; crash, replay, rotation, and log-redaction drills remain.
7. **Partially completed:** the production HTTPS edge, enforced Cloud Armor policy, private-ingress Cloud Run, regional-HA Cloud SQL, point-in-time restore drill, and end-to-end authority acceptance were completed; the edge and the regional database were removed on 2026-12-08 to save cost. Alert policies and operator runbooks remain.

Infrastructure provisioning does not begin before steps 1 and 2 freeze the protocol clients must support.

## Non-goals

- User accounts, login, recovery, or cross-daemon identity.
- Refresh-token rotation or reuse detection in v1.
- Multi-region PostgreSQL or active-active broker state.
- Redis, queues, event buses, or a generic storage framework.
- Relay-side token introspection.
- Immediate revocation of already issued access JWTs.
- Automated asymmetric key rotation.
- Long-term storage of request-level security events in PostgreSQL.
