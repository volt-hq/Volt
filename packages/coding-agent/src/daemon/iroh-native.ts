import type { IrohBiStreamLike } from "../core/protocol/transport/iroh-transport.ts";
import nativeAdapter from "../remote/iroh-native-adapter.cjs";

/** Minimal structural typings for the Volt-owned Iroh binding surface. */

export interface IrohNodeIdLike {
	toString(): string;
}

export interface IrohWatchHandleLike {
	stop(): Promise<void>;
}

export type IrohHomeRelayWatchCallback = (errorOrRelayUrls: unknown, relayUrls?: string[]) => void;

export interface IrohSecretKeyLike {
	toBytes(): number[];
}

export interface IrohEndpointAddrLike {
	id(): IrohNodeIdLike;
	relayUrl(): string | null;
	directAddresses(): string[];
}

export interface IrohEndpointLike {
	id(): IrohNodeIdLike;
	addr(): IrohEndpointAddrLike;
	online(): Promise<void>;
	close(): Promise<void>;
	insertRelay?(config: IrohRelayConfigLike): Promise<void>;
	reconnectRelay?(config: IrohRelayConfigLike): Promise<void>;
	removeRelay?(url: string): Promise<boolean>;
	watchAddr?(callback: () => void): IrohWatchHandleLike;
	watchHomeRelay?(callback: IrohHomeRelayWatchCallback): IrohWatchHandleLike;
	acceptNext(): Promise<IrohIncomingLike | null | undefined>;
	secretKey(): IrohSecretKeyLike;
}

/** A freshly bound native endpoint, before any test decoration. */
export interface IrohBoundEndpointLike extends IrohEndpointLike {
	/** Local socket addresses (`ip:port`, IPv6 bracketed) the endpoint is bound to. */
	boundSockets(): string[];
}

/** Where an incoming connection came from. */
export interface IrohIncomingAddrLike {
	/** One of "ip" | "relay" | "custom". */
	kind: string;
	addr?: string;
	/** Remote endpoint id (relay only). */
	endpointId?: string;
	description?: string;
}

export interface IrohIncomingLike {
	accept(): Promise<IrohAcceptingLike>;
	refuse(): Promise<void>;
	/** Fails once the incoming was accepted or refused. */
	remoteAddr?(): Promise<IrohIncomingAddrLike>;
}

export interface IrohAcceptingLike {
	connect(): Promise<IrohConnectionLike>;
}

export interface IrohConnectionLike {
	remoteId(): IrohNodeIdLike;
	acceptBi(): Promise<IrohBiStreamLike>;
	setMaxConcurrentBiStreams(count: bigint): void;
	close(errorCode: bigint, reason: number[]): void;
	closed(): Promise<unknown>;
}

export interface IrohEndpointBuilderLike {
	relayMode(mode: unknown): void;
	secretKey(key: number[]): void;
	alpns(alpns: number[][]): void;
	/** Pin the socket for one address family (`host:port`); binding fails if the port is taken. */
	bindAddr(addr: string): void;
	bind(): Promise<IrohBoundEndpointLike>;
}

export interface IrohRelayConfigLike {
	url: string;
	quicPort?: number;
	authToken?: string;
}

export interface IrohRelayMapLike {
	insert(config: IrohRelayConfigLike): void;
}

export interface IrohBindingCapabilities {
	connectedHomeRelayWatch: boolean;
	reconnectRelay: boolean;
}

export interface IrohModuleLike {
	bindingCapabilities(): IrohBindingCapabilities;
	Endpoint: { builder(): IrohEndpointBuilderLike };
	EndpointAddr: new (id: IrohNodeIdLike, relayUrl?: string | null, addresses?: string[]) => IrohEndpointAddrLike;
	EndpointTicket: { fromAddr(addr: IrohEndpointAddrLike): { toString(): string } };
	RelayMap: { empty(): IrohRelayMapLike };
	RelayMode: { disabled(): unknown; custom(map: IrohRelayMapLike): unknown; customFromUrls(urls: string[]): unknown };
	presetMinimal(builder: IrohEndpointBuilderLike): void;
	presetN0(builder: IrohEndpointBuilderLike): void;
	presetN0DisableRelay(builder: IrohEndpointBuilderLike): void;
}

export interface IrohNativeLoadResult {
	iroh?: IrohModuleLike;
	packageVersion?: string;
	capabilities?: IrohBindingCapabilities;
	error?: unknown;
}

export function loadIrohModule(): IrohNativeLoadResult {
	const { iroh, irohLoadError, irohPackageVersion } = nativeAdapter.loadIroh() as {
		iroh?: unknown;
		irohLoadError?: unknown;
		irohPackageVersion?: unknown;
	};
	const packageVersion = typeof irohPackageVersion === "string" ? irohPackageVersion : undefined;
	if (!iroh) {
		return {
			error: irohLoadError,
			...(packageVersion === undefined ? {} : { packageVersion }),
		};
	}
	const typedIroh = iroh as IrohModuleLike;
	let capabilities: IrohBindingCapabilities;
	try {
		capabilities = typedIroh.bindingCapabilities();
	} catch (error) {
		return {
			error: new Error("the installed Volt Iroh binding does not expose relay recovery capabilities", {
				cause: error,
			}),
		};
	}
	if (!capabilities.connectedHomeRelayWatch || !capabilities.reconnectRelay) {
		return { error: new Error("the installed Volt Iroh binding lacks required relay recovery capabilities") };
	}
	return {
		iroh: typedIroh,
		capabilities,
		...(packageVersion === undefined ? {} : { packageVersion }),
	};
}

export type IrohHandshakeErrorClass = "timeout" | "closed" | "alpn" | "tls" | "other";

/**
 * Classify why `Incoming.accept()`, `Accepting.connect()` or
 * `Connection.acceptBi()` failed.
 *
 * The binding gives no error kind, only a message: the Rust debug text of the
 * connection error from `accept()` and `acceptBi()`, and its display text from
 * `connect()`. Both start with the variant and its TLS alert code. A reason the
 * peer chose can follow, so every expression is anchored and none reads past
 * the code. The debug text `ApplicationClosed(` was captured from the binding;
 * `ConnectionClosed(` and `Reset` follow the names of their variants.
 */
export function classifyIrohHandshakeError(error: unknown): IrohHandshakeErrorClass {
	if (!(error instanceof Error)) return "other";
	// With RUST_BACKTRACE or RUST_ERROR_LOCATION set, connect() puts its call site first.
	const text = error.message.replace(/^ConnectingError::ConnectionError \([^\n]*\)\nCaused by:\n {4}/, "");
	if (/^(?:TimedOut|timed out)(?:\n|$)/.test(text)) return "timeout";
	const alert =
		/^(?:TransportError\(Error \{ code: Code::crypto\(([0-9a-f]{2})\)|(?:aborted by peer: )?the cryptographic handshake failed: error (\d+))/.exec(
			text,
		);
	// TLS alert 120 is no_application_protocol. The debug text writes it in hex.
	if (alert !== null) return alert[1] === "78" || alert[2] === "120" ? "alpn" : "tls";
	const closed =
		/^(?:(?:aborted|closed) by peer: |(?:Application|Connection)Closed\(|(?:Reset|reset by peer)(?:\n|$))/;
	return closed.test(text) ? "closed" : "other";
}

export function formatIrohLoadError(error: unknown): string {
	const detail = error instanceof Error ? error.message : error ? String(error) : "unknown native adapter error";
	return [
		"The required @hansjm10/volt-iroh wrapper could not load its platform-native binding.",
		`Native binding error: ${detail}`,
		"Reinstall Volt with optional dependencies enabled on a supported platform, then retry.",
		"If optional dependencies were omitted, reinstall without `--omit=optional`.",
	].join("\n");
}
