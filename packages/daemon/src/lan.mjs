// The parent holds stdin open for exactly one set of live candidates. EOF
// also withdraws the announcement on an unexpected parent exit.
import { announceLanHost, lanBinding } from "./src/daemon/iroh-lan-announcement.ts";

const [, node, port, ...sockets] = process.argv;
const binding = lanBinding(Number(port), sockets);
if (binding) {
	const ad = announceLanHost(node, binding);
	const closed = new Promise((resolve) => process.stdin.once("end", resolve).resume());
	try {
		await Promise.race([closed, ad.ready.then(() => closed)]);
	} finally {
		await ad.stop();
	}
}
