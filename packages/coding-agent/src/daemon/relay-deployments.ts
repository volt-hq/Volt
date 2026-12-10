/**
 * The Volt-operated relay deployments and the credential service that issues
 * access for each. Endpoints bind against the production relays by default
 * ("production" mode); the n0 public relays ("development" mode) are for
 * development only and must be opted into via VOLT_IROH_RELAY_MODE=development.
 *
 * The Volt iOS app accepts only these relay/service pairs for managed relay
 * pairing, so changing them can break shipped app builds. See "iOS app
 * compatibility" in AGENTS.md.
 */
export const VOLT_PRODUCTION_RELAY_URLS = ["https://iroh-relay-us-central.volt-cli.dev"];
export const VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL = "https://credentials.volt-cli.dev";
export const VOLT_CANARY_RELAY_URLS = ["https://iroh-relay-us-central-canary.volt-cli.dev"];
export const VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL = "https://credentials-canary.volt-cli.dev";

/**
 * The development deployment: a JWT relay and a scripted credential service on this machine
 * (volt-app `scripts/e2e/pro-rig.sh`), for exercising managed relay access without Volt's
 * infrastructure. It is the one plain-HTTP, loopback relay a daemon binds and a pairing ticket
 * may name, selected only by setting VOLT_IROH_RELAY_URLS to exactly this relay. Debug builds of
 * the iOS app accept this pair; release builds reject it.
 */
export const VOLT_LOCAL_RELAY_URLS = ["http://127.0.0.1:3340"];
export const VOLT_LOCAL_RELAY_CREDENTIAL_SERVICE_URL = "http://127.0.0.1:8085";
