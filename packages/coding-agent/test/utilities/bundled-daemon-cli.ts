import { vi } from "vitest";
import * as config from "../../src/config.ts";
import { testPackageDir } from "../cli-process.ts";

/** Resolve the real daemon and worker commands against this run's dist/cli.js, without changing child environments. */
export function useBundledDaemonCli(): () => void {
	const resolver = vi.spyOn(config, "getPackageDir").mockReturnValue(testPackageDir());
	return () => resolver.mockRestore();
}
