import { describe, expect, it } from "vitest";
import { getPathCommandArgument } from "../src/modes/interactive/interactive-mode.ts";

describe("getPathCommandArgument", () => {
	it("strips quotes from /import path arguments", () => {
		expect(getPathCommandArgument('/import "path/to/session.jsonl"', "/import")).toBe("path/to/session.jsonl");
		expect(getPathCommandArgument('/import "path with spaces/session.jsonl"', "/import")).toBe(
			"path with spaces/session.jsonl",
		);
	});

	it("preserves apostrophes in unquoted /import path arguments", () => {
		expect(getPathCommandArgument("/import john's/session.jsonl", "/import")).toBe("john's/session.jsonl");
	});

	it("enforces command token boundaries", () => {
		expect(getPathCommandArgument("/important /tmp/session.jsonl", "/import")).toBe(undefined);
		expect(getPathCommandArgument("/exporter out.html", "/export")).toBe(undefined);
		expect(getPathCommandArgument("/import /tmp/session.jsonl", "/import")).toBe("/tmp/session.jsonl");
	});
});
