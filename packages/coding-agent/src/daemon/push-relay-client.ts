import { DEFAULT_IROH_REMOTE_PUSH_RELAY_URL, IrohRemotePushRelayHttpClient } from "../core/remote/iroh/push.ts";

type PushRelayConfig = { pushRelayUrl?: string; pushRelayAuthToken?: string };

function pushRelayBaseUrl(config: PushRelayConfig, env: Record<string, string | undefined>): string {
	return config.pushRelayUrl ?? env.VOLT_PUSH_RELAY_URL ?? DEFAULT_IROH_REMOTE_PUSH_RELAY_URL;
}

/** Whether the daemon sends to the managed push relay, the only destination that receives managed credentials. */
export function usesManagedPushRelay(
	config: PushRelayConfig,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const baseUrl = pushRelayBaseUrl(config, env);
	try {
		// Match the HTTP client's trailing-slash handling and URL resolution. The
		// function path is part of the authority boundary, not just the origin.
		return new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).href === `${DEFAULT_IROH_REMOTE_PUSH_RELAY_URL}/`;
	} catch {
		// Invalid custom URLs still fail at request time, without managed auth.
		return false;
	}
}

/** Bind managed credentials to the managed push endpoint, never a custom destination. */
export function createDaemonPushRelayClient(
	config: PushRelayConfig,
	getManagedAccessToken: () => string | undefined,
	env: Record<string, string | undefined> = process.env,
): IrohRemotePushRelayHttpClient {
	const useManagedAuth = usesManagedPushRelay(config, env);
	return new IrohRemotePushRelayHttpClient({
		baseUrl: pushRelayBaseUrl(config, env),
		authToken: () =>
			(useManagedAuth ? getManagedAccessToken() : undefined) ??
			config.pushRelayAuthToken ??
			env.VOLT_PUSH_RELAY_AUTH_TOKEN,
	});
}
