import { readFileSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../../../src/core/bash-executor.ts";
import { execCommand } from "../../../src/core/exec.ts";
import type { BashOperations } from "../../../src/core/tools/bash.ts";
import { DEFAULT_MAX_BYTES } from "../../../src/core/tools/truncate.ts";

/** A script that writes `text` to `stream` in two chunks, splitting its first character's UTF-8 bytes. */
function splitWriteScript(stream: "stdout" | "stderr", text: string): string {
	return [
		`const bytes = Buffer.from(${JSON.stringify(text)}, "utf8");`,
		`process.${stream}.write(bytes.subarray(0, 2), () => {`,
		`	setTimeout(() => process.${stream}.write(bytes.subarray(2)), 150);`,
		"});",
	].join("\n");
}

describe("issue #1268 extension exec output decoding", () => {
	it("keeps a multibyte character whose bytes arrive in two stdout chunks", async () => {
		// "€" is three bytes in UTF-8; the first chunk carries two of them.
		const result = await execCommand(process.execPath, ["-e", splitWriteScript("stdout", "€ total")], process.cwd());

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("€ total");
	});

	it("keeps a multibyte character whose bytes arrive in two stderr chunks", async () => {
		const result = await execCommand(process.execPath, ["-e", splitWriteScript("stderr", "€ failed")], process.cwd());

		expect(result.code).toBe(0);
		expect(result.stderr).toBe("€ failed");
	});
});

describe("issue #1268 extension exec output cap", () => {
	/** A script that writes `count` lines of `line` to `stream`. */
	function repeatScript(stream: "stdout" | "stderr", line: string, count: number): string {
		return `process.${stream}.write(${JSON.stringify(`${line}\n`)}.repeat(${count}));`;
	}

	it("keeps the start of stdout up to the limit and reports the truncation", async () => {
		const result = await execCommand(
			process.execPath,
			["-e", repeatScript("stdout", "0123456789", 5000)],
			process.cwd(),
			{
				maxOutputBytes: 1100,
			},
		);

		expect(result.code).toBe(0);
		expect(result.stdoutTruncated).toBe(true);
		expect(result.stdout).toBe("0123456789\n".repeat(100));
		expect(result.stderr).toBe("");
		expect(result.stderrTruncated).toBeUndefined();
	});

	it("applies the limit to stderr separately", async () => {
		const script = `${repeatScript("stdout", "out", 2)}${repeatScript("stderr", "error line", 5000)}`;
		const result = await execCommand(process.execPath, ["-e", script], process.cwd(), { maxOutputBytes: 110 });

		expect(result.stdout).toBe("out\nout\n");
		expect(result.stdoutTruncated).toBeUndefined();
		expect(result.stderr).toBe("error line\n".repeat(10));
		expect(result.stderrTruncated).toBe(true);
	});

	it("does not end truncated output inside a multibyte character", async () => {
		// Each "€" is three bytes, so a 10-byte limit falls inside the fourth one.
		const result = await execCommand(
			process.execPath,
			["-e", repeatScript("stdout", "€€€€€€€€", 50)],
			process.cwd(),
			{
				maxOutputBytes: 10,
			},
		);

		expect(result.stdout).toBe("€€€");
		expect(result.stdoutTruncated).toBe(true);
	});

	it("returns output under the limit unchanged and unmarked", async () => {
		const result = await execCommand(process.execPath, ["-e", repeatScript("stdout", "line", 3)], process.cwd());

		expect(result).toEqual({ stdout: "line\nline\nline\n", stderr: "", code: 0, killed: false });
	});
});

describe("issue #1268 user shell output bound", () => {
	it("returns the complete byte-bounded tail of multibyte output and keeps all of it on disk", async () => {
		// Three-byte characters: each line is far larger in bytes than in characters.
		const lineCount = 4000;
		const lines = Array.from({ length: lineCount }, (_, index) => `${index} ${"漢".repeat(40)}\n`);
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let start = 0; start < lineCount; start += 25) {
					onData(Buffer.from(lines.slice(start, start + 25).join(""), "utf8"));
				}
				return { exitCode: 0 };
			},
		};

		const result = await executeBashWithOperations("print", process.cwd(), operations);
		try {
			expect(result.exitCode).toBe(0);
			expect(result.truncated).toBe(true);
			expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			// The tail ends at the last line and holds whole consecutive lines before it.
			const shown = result.output.split("\n").filter((line) => line.length > 0);
			expect(shown.length).toBeGreaterThan(100);
			expect(shown.map((line) => `${line}\n`)).toEqual(lines.slice(lineCount - shown.length));
			expect(readFileSync(result.fullOutputPath ?? "", "utf8")).toBe(lines.join(""));
		} finally {
			if (result.fullOutputPath) rmSync(result.fullOutputPath, { force: true });
		}
	});
});
