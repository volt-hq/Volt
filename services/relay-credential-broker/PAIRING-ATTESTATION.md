# Pairing attestation rollout

Issue: https://github.com/volt-hq/Volt/issues/387
Companion app: https://github.com/volt-hq/volt-app/issues/278

## Evidence and change

On September 11, 2026, the real TestFlight installation failed inside forced
`AppTransaction.refresh()` before broker approval. Apple system logs showed a
missing account token on one attempt and a sandbox authentication HTTP 502 on a
later attempt. StoreKit classified the latter as cancellation despite completed
sign-in. These observations do not establish a TestFlight-only Apple bug.

The diagnostic app verified `AppTransaction.shared` immediately and again after
relaunch, with proof age increasing from 0 to 103 seconds. It is usable cached
installation evidence, not a fresh pairing proof. The coordinated changes use
that verified evidence plus a two-minute, single-use, request-bound App Attest
challenge and monotonic assertion counter. App Store verification, device digest,
current subscription lookup and limited-use Firebase App Check remain required.

## Deployment prerequisites

Do not publish the companion app before the canary broker supports the new
routes. An iOS TestFlight GitHub Action uploads only the app; this repository has
no broker deployment Action. Broker deployment uses the reviewed Cloud Run
process in `deploy/canary.sh` (or an explicitly approved revision update).

Before deploying the broker:

1. Verify the release archive's signed `application-identifier`; configure that
   complete value as `VOLT_APP_ATTEST_APP_ID`. The prefix need not equal Team ID.
   The signed TestFlight build 4 artifact was inspected on September 11, 2026:
   `application-identifier=FLCDL5CJU2.com.hansjm10.volt`, production App Attest,
   `get-task-allow=false`. Canary defaults to this verified App ID; a future
   signing-prefix change requires review of the new signed authority.
2. Preserve the existing canary database, KMS key, issuer/audience and Firebase
   allowlist. Set `VOLT_APP_STORE_MODE=apple`, `VOLT_APP_CHECK_MODE=firebase`,
   `VOLT_APP_STORE_ENVIRONMENTS=Sandbox`, and the exact canary issuer. Startup
   rejects missing App Attest authority. Ensure the deployment environment
   includes the new variable. The updated canary script supplies it through
   `VOLT_APP_ATTEST_CANARY_APP_ID` with the verified default above.
3. Permit POST to the three new `/attestation/status`, `/attestation/challenge`
   and `/attestation/register` routes under an existing claim path at the edge,
   with the approval rate budget. Bodies are capped at 128 KiB to accommodate a
   48 KiB signed transaction plus a bounded 24 KiB base64 attestation. Assertion
   objects are capped at 1 KiB, responses at 16 KiB in the app.
4. Back up and apply migration 0004 through normal broker startup. It adds key
   and challenge tables without resetting current grants or credentials. Old
   receipt-consumption records remain available to reviewed privacy deletion.
   Coordinate the migration and traffic cutover: the old broker rejects unknown
   migrations on startup, so staging a new revision at zero traffic can make old
   instances unable to start once migration 0004 is applied. Use a maintenance
   window and promptly move traffic to the ready new revision. A code-only
   rollback to the old schema-0003 binary is not safe.
5. Verify broker readiness, issuer and new-route responses before publishing the
   paired app commit through its signed TestFlight workflow.

Canary uses Sandbox purchases but **production App Attest**. Production uses
Production purchases and production App Attest. When signed extensions are
present, the broker requires validation category 2 (TestFlight) or 3
(developer-signed, installed from Xcode) for canary, or 4 (App Store) for
production, and an exact matching build version. Nonempty but
malformed, partial or incompatible metadata fails closed.

Apple introduced these extensions in iOS 27; valid attestations and assertions
without extensions are accepted after all nonce/signature and authority checks.
On that format, the build is request-bound but is not independently Apple-attested
executable metadata, and the distribution category is unavailable. No client OS
claim selects a weaker validation path. Removing signed extensions invalidates
the certificate nonce or assertion signature.

### Confirmed iOS 26 rejection and approved correction

TestFlight 1.0.0 build 5 on Jordan's iPhone, iOS 26.6, reached canary registration
at `2026-09-11T18:40:32.156682861Z` and failed with the bounded diagnostic
`stage=register reason=apple_metadata_missing`. The broker had accepted the
chain, App ID, production AAGUID and credential key, but incorrectly required
iOS 27 metadata before checking the certificate nonce. Apple's
[WWDC26 App Attest session](https://developer.apple.com/videos/play/wwdc2026/201/)
explicitly introduces these extensions on iOS 27 for both object types.
The user approved accepting cryptographically verified objects without these
extensions and deploying that correction to canary. Fresh challenge consumption,
assertion counters, Apple receipt/device/subscription checks and limited-use
Firebase App Check remain required. Real-device pairing must still be validated.

The corrected canary accepted build 5's registration at
`2026-09-11T18:58:18.670839Z`, but final approval returned 401. Extended bounded
diagnostics identified `approve / apple_assertion_flags` on the next attempt at
`2026-09-11T19:07:44.095445708Z`. The verifier incorrectly required flags 0;
independent published iPhone assertions use 0x40. Those signatures also exposed
a second verifier error: ECDSA-SHA256 verification must hash the constructed
nonce before passing it to Go's digest-taking `VerifyASN1` API. Four pinned
public device vectors fail each old check independently and pass only after
both corrections. Tests reject changed requests and the old single-hash signing
form. The exact flag value and signature on Jordan's phone were not logged;
real-device final approval remains the acceptance gate. No signature bypass,
alternate signature algorithm or relaxed replay requirement is introduced.

### Successful TestFlight acceptance and final deployment

TestFlight 1.0.0 build 5 on Jordan's iPhone, iOS 26.6, connected successfully
after runtime commit `bc88caa59`. Canary logs confirm the existing registered
key was usable, approval returned 200 at `2026-09-11T19:14:38.555768Z`, and
daemon exchange returned 200 at `2026-09-11T19:14:38.798136Z`; the user confirmed
the app connected. No daemon restart, app update or credential reset was needed.

Canary now serves 100% from `relay-credential-broker-canary-assertionfix-bc88caa59`.
Under the user's prior production authorization, production also serves 100%
from `relay-credential-broker-production-assertionfix-bc88caa59`. Both use image
`sha256:17e6629124813f1b0ba84d872a55ebbe5cfc54a740404fcafbeba0225a3a2bd8`
from Cloud Build `3e210185-37c3-4f0a-8daf-b46c891a94d4`.
Both public health checks passed and unauthenticated/invalid attestation requests
remain rejected. Environment, secret references, service accounts, revision
annotations and signing keys were preserved; production ingress and
Production-only purchase settings are unchanged. These image updates require no
new migration. Earlier deployment records below describe the initial rollout.

Real App Store distribution acceptance, cold reconnect and ordinary credential
refresh remain separate validation steps; the successful TestFlight pairing
does not establish those results.

### iOS 27 authenticator flags correction

On 2026-12-04 canary registration failed with `stage=register
reason=apple_authenticator_flags`, before and after the #1130 deployment. The
verifier required flags exactly 0x40, but iOS 27 devices set ED (0xc0) when they
append the extensions map, on attestations and assertions
([report](https://github.com/vettid/vettid-vault/pull/118)). Apple's published
sample attestation carries extensions with 0x40. The verifier now accepts 0x40
or 0xc0, rejects ED without extension bytes, and rejects every other flag. The
nonce and assertion signature still cover all authenticator bytes.

The next attempt, from a build installed through Xcode, failed with
`validation_category_mismatch` and logged `observedCategory=3`. The user
approved canary also accepting developer-signed category 3. Only builds signed
for the pinned App ID can produce it. Production still accepts only App Store
category 4, and the verifier refuses to combine 4 with categories 2 or 3.

## Acceptance on the existing TestFlight installation

Install the new TestFlight build through TestFlight, preserving app data. Record
version, build, commit, OS and broker revision. Keep daemon identity and saved
hosts; no purchase, restore, credential reset or daemon restart is required.

- Capture one normal pairing. Verify shared installation proof, App Attest key
  registration, challenge/assertion approval, broker exchange and authenticated
  host discovery. Record only bounded stage/error identifiers.
- Retry a deliberately lost approval response with the same claim/node/refresh
  hash but a fresh limited-use token, nonce and higher counter; endpoint/grant
  authority must remain identical.
- Relaunch the app and confirm reconnect and ordinary credential refresh.
- Against isolated fixtures, reject changed claim/host/node/refresh/proof/device/
  issuer/token/key/build, expired nonce, old counter, consumed challenge/token,
  invalid Apple chains/signatures, wrong environment/category, malformed or
  stripped metadata and inactive subscription. Accept valid signed objects with
  and without extensions. Failed approval must roll back all replay state.

Never log or attach raw receipts, JWS, App Attest objects, tokens, pairing secrets,
account identifiers or device identifiers. App Attest keys are not automatically
pruned to reset counters; exhausted capacity fails closed and needs an explicit
retention review. Recovery after loss of a previously registered hardware key is
not an automatic credential-reset path.

A rollback must keep the database and authority intact. Old app/broker approval
protocols are incompatible; coordinate any code rollback without deleting the
new key counters or re-enabling a receipt-only approval path.

## Production requirements

For production, deploy the matching broker image to
`relay-credential-broker-production` with `VOLT_APP_ATTEST_APP_ID` set to the
verified signed App ID, its existing production KMS/database/Firebase authority,
Production-only App Store verification and the production issuer/audience.
When signed metadata is present, its verifier requires App Store category 4.
The iOS 26 correction needs the same broker image update in production after
canary acceptance; it requires no new app build or database migration.
Add the three POST attestation routes to the production edge allowlist and keep
the bounded body/rate controls. Take a backup and apply migration 0004 without
resetting grants, counters or credentials. Validate with an App Store-distributed
installation; a TestFlight upload is not production acceptance. The user
authorized the production broker deployment on September 11, 2026 while CI
finishes, noting there are no users. App Store publication remains separate.

## Canary deployment record — September 11, 2026

The authorized deployment serves 100% of canary traffic from
`relay-credential-broker-canary-appattest-c3675d07b`, built from runtime commit
`c3675d07b` (Cloud Build `357cfcc6-6a08-4adf-a87e-2e2fb1170281`). Image digest:
`sha256:b08b8d5ef578de6c99208d4557e0e1742a59224d47aa8b70128f36f4c2517ecc`.
Cloud SQL backup `1789145553339` completed before deployment. The existing
database, signing authority, issuer/audience and Firebase configuration were
preserved; the new App Attest App ID is the verified value above.

The staged revision passed readiness before traffic cutover. The public canary
origin returned 503 while traffic still targeted the old revision after the
migration; service recovered after moving traffic to the new revision. Public
`/livez` and `/readyz` now return 200, JWKS is available, and all three new routes
reject missing/invalid authentication or input. These probes created no claims
and do not establish successful real-device App Attest enrollment or pairing.

## Production deployment record — September 11, 2026

Production serves 100% of traffic from
`relay-credential-broker-production-appattest-c3675d07b`, using the identical
runtime image digest recorded for canary. Cloud SQL backup `1789147655455`
completed successfully at `2026-09-11T17:29:06.824Z` before deployment. Migration
0004 ran through startup, followed immediately by the traffic switch to the
ready new revision.

Only the image and `VOLT_APP_ATTEST_APP_ID` were changed in the container
configuration. The production database attachment, service account, secret
references, KMS authority and all existing environment settings were preserved.
Production-only purchases and validation category 4 remain required. Public
health endpoints return 200, JWKS matches the pre-deployment key set, and the
three attestation routes reject unauthenticated or invalid requests. No claims
were created by probes. Real App Store enrollment and pairing remain unvalidated.

Production had a Cloud Armor policy until 2026-12-08, when it was deleted to save
cost. Policy `relay-credential-broker-production-v1`, rule 110, then included the
three attestation POST paths in the existing approval budget of 60 requests per
minute per IP. Exact hostname and method checks, default deny, other rules and
rate-limit settings were preserved. Unknown attestation paths and GET requests to
attestation endpoints were denied. The rule's path matcher was
`^/v1/pairing-claims/[^/]+/(?:approve|attestation/(?:status|challenge|register))$`.

## Approved parser dependencies

The user approved `github.com/fxamacker/cbor/v2 v2.9.3` and its dependency
`github.com/x448/float16 v0.8.4` on September 11, 2026 after checksum, MIT-license,
release and decoder-limit review. Only these versions/checksums are added to the
module files. The decoder rejects duplicate keys, tags, indefinite lengths,
invalid UTF-8, unknown fields and excessive nesting/collection sizes; outer
object sizes are bounded before decoding.
