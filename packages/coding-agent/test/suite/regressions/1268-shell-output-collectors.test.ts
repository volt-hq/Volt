import { describe, expect, it } from "vitest";
import { execCommand } from "../../../src/core/exec.ts";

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
