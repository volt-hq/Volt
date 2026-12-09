import { afterEach, describe, expect, it, vi } from "vitest";
import type { BashOperations } from "../src/core/tools/bash.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import type * as ShellPaths from "../src/utils/shell-paths.ts";
import { getShellPathMapping, type ShellPathMapping } from "../src/utils/shell-paths.ts";

vi.mock("../src/utils/shell-paths.ts", async (importOriginal) => ({
	...(await importOriginal<typeof ShellPaths>()),
	getShellPathMapping: vi.fn(),
}));

const mockedMapping = vi.mocked(getShellPathMapping);

function shellOfKind(kind: ShellPathMapping["kind"]): ShellPathMapping {
	return { kind, mounts: [], root: "C:\\shell", cygdrivePrefix: kind === "msys" ? "/" : "/cygdrive" };
}

function guidelines(options?: Parameters<typeof createBashToolDefinition>[1]): string {
	return (createBashToolDefinition("/work", options).promptGuidelines ?? []).join("\n");
}

describe("bash tool MSYS path conversion guideline", () => {
	afterEach(() => {
		mockedMapping.mockReset();
	});

	it("is added for an MSYS shell, probing the configured shell path", () => {
		mockedMapping.mockReturnValue(shellOfKind("msys"));
		expect(guidelines({ shellPath: "C:\\msys64\\usr\\bin\\bash.exe" })).toContain("MSYS2_ARG_CONV_EXCL='*'");
		expect(mockedMapping).toHaveBeenCalledWith("C:\\msys64\\usr\\bin\\bash.exe");
	});

	it("is left out for Cygwin, other shells, and custom operations", () => {
		mockedMapping.mockReturnValue(shellOfKind("cygwin"));
		expect(guidelines()).not.toContain("MSYS2_ARG_CONV_EXCL");
		mockedMapping.mockReturnValue(undefined);
		expect(guidelines()).not.toContain("MSYS2_ARG_CONV_EXCL");
		mockedMapping.mockReturnValue(shellOfKind("msys"));
		const operations: BashOperations = { exec: async () => ({ exitCode: 0 }) };
		expect(guidelines({ operations })).not.toContain("MSYS2_ARG_CONV_EXCL");
	});
});
