import { expect, it } from "vitest";
import { lanBinding, lanServiceOptions } from "../src/daemon/iroh-lan-announcement.ts";

it("only advertises current private IPv4 addresses on the bound port", () => {
	const lan = ["192.168.1.15", "172.16.1.1", "172.31.0.2", "10.1.2.3"];
	const all = [...lan, "172.15.0.1", "172.32.0.1", "169.254.0.2", "127.0.0.1", "203.0.113.2", "10.0.0.1", "fd00::2"];
	const interfaces = { en0: all.map((address) => ({ address, internal: address === "10.0.0.1" })) };
	const sockets = all.map((address) => `${address}:47000`);
	expect(lanBinding(47000, [...sockets, "10.3.2.1:47000"], interfaces)).toEqual({
		addresses: lan.sort(),
		port: 47000,
	});
	expect(lanBinding(48000, sockets, interfaces)).toBeUndefined();
	expect(lanBinding(undefined, sockets, interfaces)).toBeUndefined();
});

it("uses the Swift matching vector, rotating only opaque names and publishing no TXT data", () => {
	const id = "0".repeat(64);
	const binding = { addresses: ["192.168.1.15"], port: 47000 };
	const options = lanServiceOptions(id, binding, "0123456789abcdef");
	expect(options).toEqual({
		name: "v1-0123456789abcdef-a16a98940e8023fc66026ed9d4c6b73a",
		hostname: expect.stringMatching(/^volt-[0-9a-f]{16}$/),
		type: "volt",
		protocol: "udp",
		port: 47000,
		disabledIpv6: true,
		restrictedAddresses: binding.addresses,
	});
	const next = lanServiceOptions(id, binding);
	expect(next.name).not.toBe(options.name);
	expect(next.hostname).not.toBe(options.hostname);
});
