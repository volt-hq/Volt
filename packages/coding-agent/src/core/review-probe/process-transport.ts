import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import { encodeProbeHeartbeat } from "./frames.ts";
import { ProbeRunnerFailure } from "./runner.ts";
import type { StartProbeTransport } from "./transport.ts";

const WRITE_BYTES = 64 * 1024;

/** Internal only. The caller supplies the host-selected executable, never a project command. */
export function spawnProbeHelper(path: string) {
	if (process.platform === "win32" || !isAbsolute(path)) throw new ProbeRunnerFailure("protocol");
	// Node copies coverage even into an empty environment unless the key is already present.
	// Undefined is omitted at exec; freezing rejects attempts to inject other runtime flags.
	const env: NodeJS.ProcessEnv = Object.create(null);
	env.NODE_V8_COVERAGE = undefined;
	let child: ChildProcess;
	try {
		child = spawn(path, ["pair"], {
			cwd: "/",
			env: Object.freeze(env),
			shell: false,
			stdio: ["ignore", "ignore", "ignore", "pipe", "pipe", "pipe"],
		});
	} catch {
		throw new ProbeRunnerFailure("protocol");
	}
	const request = child.stdio?.[3];
	const result = child.stdio?.[4];
	const liveness = child.stdio?.at(5);
	if (
		!child.pid ||
		!(request instanceof Writable) ||
		!(result instanceof Readable) ||
		!(liveness instanceof Writable)
	) {
		// An unsuccessful spawn can still emit 'error' on the next tick. Never forward its path.
		child.on("error", () => {});
		for (const pipe of child.stdio ?? []) pipe?.destroy();
		if (child.pid) child.kill("SIGKILL");
		throw new ProbeRunnerFailure("protocol");
	}
	return { child, request, result, liveness };
}

/** One process per pair. The runner owns framing, deadlines and the decision to kill. */
export function createProcessProbeTransport(path: string): StartProbeTransport {
	return (events) => {
		const { child, request, result, liveness } = spawnProbeHelper(path);
		let disposed = false;
		let failureReported = false;
		let interrupt: (() => void) | undefined;

		async function writeRequest(chunk: Uint8Array) {
			if (interrupt || !request.writable) throw new ProbeRunnerFailure("protocol");
			try {
				// Only one bounded view outstanding, even for multi-MiB file bodies. A write callback
				// waits for the slice to flush, not just for space in the stream's queue.
				for (let offset = 0; offset < chunk.length; offset += WRITE_BYTES) {
					if (!request.writable) throw new ProbeRunnerFailure("protocol");
					const slice = chunk.subarray(offset, offset + WRITE_BYTES);
					await new Promise<void>((resolve, reject) => {
						const cancel = () => reject(new ProbeRunnerFailure("protocol"));
						interrupt = cancel;
						request.write(slice, (error) => (error ? cancel() : resolve()));
					});
				}
			} finally {
				interrupt = undefined;
			}
		}

		function closeRequest() {
			interrupt?.();
			request.destroy();
		}

		const heartbeat = encodeProbeHeartbeat();
		let sending = false;
		const timer = setInterval(() => {
			// Node's extra pipes are sockets. A peer close can finish the writable side
			// without an error event, even while the helper is still running.
			if (!liveness.writable) {
				closeLiveness();
				failed();
				return;
			}
			if (sending) return;
			sending = true;
			liveness.write(heartbeat, () => {
				sending = false;
			});
		}, 1000);
		timer.unref();

		function closeLiveness() {
			clearInterval(timer);
			liveness.destroy();
		}

		function failed() {
			if (disposed || failureReported) return;
			failureReported = true;
			events.failed();
		}
		child.on("error", failed);
		request.on("error", failed);
		result.on("error", failed);
		liveness.on("error", failed);
		result.on("readable", () => {
			// A request for more bytes than are available would block on a short reply (e.g. ready).
			while (!result.destroyed && result.readableLength > 0) {
				let consumed = false;
				const more = events.readable((limit) => {
					const bytes: Uint8Array = result.read(Math.min(limit, result.readableLength));
					consumed = bytes.length > 0;
					return bytes;
				});
				if (!more || !consumed) {
					result.destroy();
					if (more) failed();
					return;
				}
			}
			if (!result.destroyed) result.read(0);
		});
		result.once("end", () => {
			if (!disposed) events.eof();
		});
		child.once("exit", (code, signal) => {
			// Bytes can still be buffered on fd 4. Only its own end event proves EOF.
			closeRequest();
			closeLiveness();
			if (!disposed) events.exit(code, signal);
		});

		return {
			writeRequest,
			closeRequest,
			closeLiveness,
			kill() {
				child.kill("SIGKILL");
			},
			dispose() {
				if (disposed) return;
				disposed = true;
				closeRequest();
				closeLiveness();
				result.destroy();
				child.unref();
			},
		};
	};
}
