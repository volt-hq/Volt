import { createHash } from "node:crypto";
import { closeSync, fstatSync, readdirSync, readSync, statSync, writeFileSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { basename, dirname, join } from "node:path";

// The test installs this file with an absolute Node shebang, not a wrapper or extra arguments.
const executable = process.argv[1];
const scenario = basename(executable, ".mjs");
const directory = dirname(executable);

function byte(fd) {
	const data = Buffer.alloc(1);
	return readSync(fd, data) === 1 ? data[0] : null;
}

if (scenario === "launch contract") {
	const canary = statSync(join(directory, "canary"));
	const inherited = readdirSync("/dev/fd").some((name) => {
		try {
			const stat = fstatSync(Number(name));
			return stat.dev === canary.dev && stat.ino === canary.ino;
		} catch (error) {
			if (error.code !== "EBADF") throw error; // readdir's own descriptor was closed
			return false;
		}
	});
	const device = statSync("/dev/null");
	const report = {
		argv: process.argv.slice(1),
		cwd: process.cwd(),
		env: Object.keys(process.env),
		devNull: [0, 1, 2].map((fd) => {
			const stat = fstatSync(fd);
			return stat.isCharacterDevice() && stat.rdev === device.rdev;
		}),
		inherited,
		request: byte(3),
		liveness: byte(5),
	};
	writeSync(4, JSON.stringify(report));
} else if (scenario === "backpressure") {
	// Hold fd 3 completely still until the third heartbeat. Echo ticks independently on fd 4.
	for (let i = 0; i < 3; i++) writeSync(4, Buffer.from([byte(5)]));
	const hash = createHash("sha256");
	const part = Buffer.alloc(8191);
	let length;
	while ((length = readSync(3, part)) > 0) hash.update(part.subarray(0, length));
	writeSync(4, hash.digest());
} else if (scenario === "fragments") {
	writeSync(4, Buffer.from([1]));
	if (byte(3) !== 1) process.exit(2);
	writeSync(4, Buffer.from([2, 3, 4, 5, 6]));
} else if (scenario === "flood") {
	writeSync(4, Buffer.alloc(1024 * 1024));
} else if (scenario === "blocked") {
	writeSync(4, Buffer.from([byte(3)]));
	while (byte(5) !== null) {
		// Ignore beats until liveness EOF.
	}
	writeSync(4, Buffer.from([0x31, 0]));
} else if (scenario === "orphan") {
	// There is no parent left to receive the result. Record EOF independently and bound our own life.
	setTimeout(() => process.exit(1), 10000).unref();
	const live = new Socket({ fd: 5, readable: true, writable: false });
	live.once("data", (bytes) => writeSync(4, bytes));
	live.once("end", () => writeFileSync(join(directory, "eof"), "closed"));
} else if (scenario === "early-eof") {
	closeSync(4);
	process.exitCode = byte(3) === 1 ? 7 : 8;
} else if (scenario === "broken") {
	closeSync(5);
	byte(3);
} else if (["release", "missing", "nonzero", "crash", "stubborn", "cancel", "early-result", "large", "retiring", "refuse"].includes(scenario)) {
	// Consume the length-prefixed open before sending ready. Only a side tag or finish follows.
	if (byte(3) !== 0x01) process.exit(2);
	const length = byte(3) * 256 + byte(3);
	for (let i = 0; i < length; i++) if (byte(3) === null) process.exit(2);
	if (scenario === "refuse") writeSync(4, Buffer.from([0x12, 2]));
	else writeSync(4, Buffer.from([0x11]));
	if (["cancel", "early-result", "large"].includes(scenario)) {
		if (byte(3) !== 0x02) process.exit(2);
		const prefix = Buffer.alloc(4096);
		let offset = 0;
		while (offset < prefix.length) {
			const count = readSync(3, prefix, offset, prefix.length - offset);
			if (!count) process.exit(2);
			offset += count;
		}
		if (scenario === "cancel") {
			writeFileSync(join(directory, "started"), "side");
			while (byte(5) !== null) {
				// The caller aborts with a side outstanding and fd 3 backpressured.
			}
		} else {
			// Echo the 53-byte identity after the size, with two successful control rows.
			const result = Buffer.concat([Buffer.from([0x21, 0]), prefix.subarray(4, 57), Buffer.from([0, 1, 1, 0, 1, 1, 0])]);
			if (scenario === "early-result") {
				writeSync(4, result);
				byte(5); // Hold the request back until the next beat or abort.
			}
			let remaining = 4 + prefix.readUInt32BE() - prefix.length;
			const part = Buffer.alloc(65536);
			while (remaining > 0) {
				const count = readSync(3, part, 0, Math.min(part.length, remaining));
				if (!count) break;
				remaining -= count;
			}
			if (scenario === "early-result" && remaining) process.exit(0);
			if (!remaining) {
				if (scenario === "large") writeSync(4, result);
				const finish = byte(3);
				if (finish !== null && finish !== 0x03) process.exit(2);
			}
		}
	} else if (scenario !== "refuse" && byte(3) !== 0x03) process.exit(2);
	if (scenario === "stubborn") writeFileSync(join(directory, "pid"), String(process.pid));
	if (scenario !== "missing" && scenario !== "refuse") writeSync(4, Buffer.from([0x31, 0]));
	if (scenario === "retiring" || scenario === "refuse") {
		closeSync(4);
		closeSync(5);
		byte(3); // Wait for the test to allow exit, without a timing race.
	}
	if (scenario === "crash") process.kill(process.pid, "SIGKILL");
	if (scenario === "nonzero") process.exitCode = 7;
	if (scenario === "stubborn") {
		closeSync(4);
		setTimeout(() => process.exit(2), 15000);
	}
} else {
	throw new Error("Unknown probe scenario");
}
