import { createHash, randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { Protocol, ServiceOptions } from "@homebridge/ciao";
// Register ciao's wire codecs without its entry point's process-wide source-map-support hook.
import "@homebridge/ciao/lib/coder/records/index.js";
import { Responder } from "@homebridge/ciao/lib/Responder.js";

export interface LanBinding {
	addresses: string[];
	port: number;
}

/** Only advertise addresses that are both local interfaces and live Iroh candidates. */
export function lanBinding(
	port: number | undefined,
	sockets: readonly string[],
	interfaces: NodeJS.Dict<readonly { address: string; internal: boolean }[]> = networkInterfaces(),
): LanBinding | undefined {
	if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
	const addresses = new Set<string>();
	for (const entries of Object.values(interfaces)) {
		for (const { address, internal } of entries ?? []) {
			if (internal || !isIPv4(address) || !sockets.includes(`${address}:${port}`)) continue;
			if (/^(?:10|192[.]168|172[.](?:1[6-9]|2[0-9]|3[01]))[.]/.test(address)) addresses.add(address);
		}
	}
	return addresses.size ? { addresses: [...addresses].sort(), port } : undefined;
}

// A public correlation hint, never proof of identity. Iroh authenticates the peer.
export function lanServiceOptions(
	hostNodeId: string,
	binding: LanBinding,
	nonce = randomBytes(8).toString("hex"),
): ServiceOptions {
	const tag = createHash("sha256")
		.update(`volt-lan-v1:${nonce}:${hostNodeId.toLowerCase()}`)
		.digest("hex")
		.slice(0, 32);
	return {
		name: `v1-${nonce}-${tag}`,
		hostname: `volt-${randomBytes(8).toString("hex")}`,
		type: "volt",
		protocol: "udp" as Protocol,
		port: binding.port,
		restrictedAddresses: binding.addresses,
		disabledIpv6: true,
	};
}

export interface LanAnnouncement {
	ready: Promise<void>;
	stop(): Promise<void>;
}

/** Return shutdown ownership immediately: probing can retry indefinitely. */
export function announceLanHost(hostNodeId: string, binding: LanBinding): LanAnnouncement {
	const responder = Responder.getResponder({ interface: binding.addresses, disableIpv6: true, advertiseIpv6: false });
	try {
		const service = responder.createService(lanServiceOptions(hostNodeId, binding));
		return { ready: service.advertise(), stop: () => responder.shutdown() };
	} catch (error) {
		void responder.shutdown().catch(() => {});
		throw error;
	}
}
