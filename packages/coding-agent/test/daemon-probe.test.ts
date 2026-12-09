import { chmodSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { encodeControlLine, PROTOCOL_VERSION } from "../src/daemon/control-protocol.ts";
import { probeControlSocket } from "../src/daemon/control-server.ts";
import { createTestSocketEndpoint, greetControlClient, listenTestServer } from "./socket-test-helpers.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

function tempSocketPath(): string {
	const endpoint = createTestSocketEndpoint("volt-probe");
	cleanups.push(endpoint.cleanup);
	return endpoint.socketPath;
}

async function startProbeServer(socketPath: string, handle: (socket: Socket) => void): Promise<Server> {
	const server = createServer((socket) => {
		greetControlClient(socket);
		handle(socket);
	});
	await listenTestServer(server, socketPath);
	return server;
}

describe("control socket probe classification", () => {
	it("classifies a shutting-down daemon as live instead of stale", async () => {
		const socketPath = tempSocketPath();
		const server = await startProbeServer(socketPath, (socket) => {
			socket.once("data", () => {
				socket.end(
					encodeControlLine({
						type: "hello_ack",
						ok: false,
						error: "shutting_down",
						version: "0.0.0-test",
						protocolVersion: PROTOCOL_VERSION,
					}),
				);
			});
		});
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

		await expect(probeControlSocket(socketPath, { version: "test" })).resolves.toMatchObject({
			kind: "live-rejected",
			reason: "shutting_down",
		});
	});

	// A Windows pipe takes its DACL from its creator; a socket file's mode is the POSIX equivalent.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"classifies a listener this process may not connect to as denied, not as no-listener",
		async () => {
			const socketPath = tempSocketPath();
			const server = await startProbeServer(socketPath, () => {});
			cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
			chmodSync(socketPath, 0o000);

			await expect(probeControlSocket(socketPath, { version: "test", timeoutMs: 500 })).resolves.toMatchObject({
				kind: "denied",
			});
		},
	);

	it("classifies a missing socket as no-listener", async () => {
		await expect(probeControlSocket(tempSocketPath(), { version: "test", timeoutMs: 50 })).resolves.toMatchObject({
			kind: "no-listener",
		});
	});
});
