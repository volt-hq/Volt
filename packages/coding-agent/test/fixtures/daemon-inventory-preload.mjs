// Exercise scheduling and trust changes through the launcher's real stdin/fd 3
// protocol without making two concurrent cold SDK loads race the host deadline.
// Factory execution and projection tests do not install this preload.
import { appendFileSync, existsSync, realpathSync } from "node:fs";
import { Socket } from "node:net";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";

const release = process.env.VOLT_TEST_INVENTORY_RELEASE;
if (release && isMainThread && process.argv[2] === "daemon" && process.argv[3] === "extension-inventory") {
	const { root, projectTrusted } = await json(process.stdin);
	if (realpathSync(root) !== realpathSync(".")) throw new Error("Probe started outside its requested root");
	appendFileSync("started", "1");
	while (!existsSync(release)) await delay(20);
	const result = { ok: true, projectTrusted, extensions: [], reviewEngines: [] };
	const output = new Socket({ fd: 3, readable: false, writable: true });
	await new Promise((resolve, reject) => {
		output.once("error", reject);
		output.end(`${JSON.stringify(result)}\n`, resolve);
	});
	process.exit(0);
}
