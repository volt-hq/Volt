import { describe, expect, it } from "vitest";
import * as sessionManagerSource from "../src/core/session-manager.ts";
import * as publicExports from "../src/index.ts";

describe("public exports", () => {
	it("keeps in-memory JSONL import internal to the session-manager module", () => {
		expect(sessionManagerSource.importSessionFromJsonlInMemory).toBeTypeOf("function");
		expect(publicExports).not.toHaveProperty("importSessionFromJsonlInMemory");
		expect(publicExports.SessionManager).not.toHaveProperty("importFromJsonlInMemory");
	});
});
