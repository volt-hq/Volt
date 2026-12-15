import assert from "node:assert/strict";
import { once } from "node:events";
import { fstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { spawnProbeHelper } from "../../src/core/review-probe/process-transport.ts";

// The test maps the canary beyond a gap in this process's descriptor table. Node marks
// low descriptors close-on-exec on startup, stopping at the first gap after fd 15.
const path = process.argv[2];
const fd = Number(process.argv[3]);
const canary = statSync(join(dirname(path), "canary"));
assert.equal(fstatSync(fd).dev, canary.dev);
assert.equal(fstatSync(fd).ino, canary.ino);
if (process.platform === "linux") {
	const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"));
	assert.ok(flags);
	assert.equal(Number.parseInt(flags[1], 8) & 0o2000000, 0, "canary must be inheritable");
	assert.throws(() => spawnProbeHelper(path), { reason: "protocol" });
} else {
	const { child, request, result, liveness } = spawnProbeHelper(path);
	const exit = once(child, "exit");
	request.write(Buffer.of(1));
	liveness.write(Buffer.of(0x2e));
	const report = JSON.parse(await text(result));
	assert.deepEqual(await exit, [0, null]);
	assert.equal(report.inherited, false);
}
assert.equal(fstatSync(fd).ino, canary.ino);
