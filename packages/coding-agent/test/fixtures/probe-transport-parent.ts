import { createProcessProbeTransport } from "../../src/core/review-probe/process-transport.ts";

// A disposable Volt process. Die without running any of the transport's cleanup code.
createProcessProbeTransport(process.argv[2])({
	readable(read) {
		if (read(1)[0] === 0x2e) process.kill(process.pid, "SIGKILL");
		return false;
	},
	eof: () => process.exit(1),
	exit: () => process.exit(1),
	failed: () => process.exit(1),
});
