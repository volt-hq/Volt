import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	authorizeToolOperation,
	getTrustedToolOperationResolver,
	type IntegrationReadAuthority,
	isToolVisibleUnderGrant,
	operationProvidesResearchEvidence,
	RESEARCH_OPERATION_GRANT_PROFILE,
	resolverCanProvideResearchEvidence,
} from "../src/core/operation-authorization.ts";

function createIntegrationAuthority(): IntegrationReadAuthority {
	return {
		hasTrustedReads: (serverId) => serverId === "trusted",
		hasTrustedToolReads: (serverId) => serverId === "trusted",
		hasTrustedResourceReads: (serverId) => serverId === "trusted",
		isTrustedToolRead: (serverId, toolName) => serverId === "trusted" && toolName === "read_issue",
	};
}

describe("operation authorization", () => {
	it("composes a reusable research grant without mode-specific tool metadata", () => {
		const read = getTrustedToolOperationResolver("read");
		const write = getTrustedToolOperationResolver("write");
		const bash = getTrustedToolOperationResolver("bash");
		const inspect = getTrustedToolOperationResolver("inspect");
		const updatePlan = getTrustedToolOperationResolver("update_plan");
		const updateProgress = getTrustedToolOperationResolver("update_plan_progress");
		const updateGoal = getTrustedToolOperationResolver("update_goal");
		expect(isToolVisibleUnderGrant(read, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(true);
		expect(isToolVisibleUnderGrant(write, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(isToolVisibleUnderGrant(bash, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(isToolVisibleUnderGrant(inspect, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(true);
		expect(isToolVisibleUnderGrant(updatePlan, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(true);
		expect(isToolVisibleUnderGrant(updateProgress, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(isToolVisibleUnderGrant(updateGoal, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(isToolVisibleUnderGrant(undefined, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);

		expect(resolverCanProvideResearchEvidence(read, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(true);
		expect(resolverCanProvideResearchEvidence(inspect, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(true);
		expect(resolverCanProvideResearchEvidence(updatePlan, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(resolverCanProvideResearchEvidence(write, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(resolverCanProvideResearchEvidence(undefined, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);

		const readDecision = authorizeToolOperation(read, { path: "README.md" }, RESEARCH_OPERATION_GRANT_PROFILE);
		expect(readDecision).toMatchObject({
			allowed: true,
			resolution: { kind: "resolved", capabilities: ["workspace.read"] },
		});
		expect(operationProvidesResearchEvidence(readDecision.resolution)).toBe(true);
		expect(authorizeToolOperation(write, { path: "README.md" }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
			allowed: false,
			missingCapabilities: ["workspace.write"],
		});
		expect(authorizeToolOperation(bash, { command: "git status" }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
			allowed: false,
			missingCapabilities: ["process.execute"],
		});
		expect(authorizeToolOperation(updatePlan, {}, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
			allowed: true,
			resolution: { capabilities: ["session.plan"] },
		});
		for (const resolver of [updateProgress, updateGoal]) {
			expect(authorizeToolOperation(resolver, {}, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
				allowed: false,
				missingCapabilities: ["session.execution"],
			});
		}
		expect(
			authorizeToolOperation(
				getTrustedToolOperationResolver("custom_extension_operation"),
				{},
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({
			allowed: false,
			resolution: { kind: "unknown" },
		});
	});

	it("resolves write and edit to scratch writes only inside the session scratch directory", () => {
		const root = mkdtempSync(join(tmpdir(), "volt-scratch-resolver-"));
		try {
			const cwd = join(root, "repo");
			const scratchDirectory = join(root, "session", "scratch");
			mkdirSync(cwd);
			mkdirSync(scratchDirectory, { recursive: true });
			const scratchWrite = { scratchDirectory, cwd, shellPath: undefined };
			for (const name of ["write", "edit"]) {
				const resolver = getTrustedToolOperationResolver(name, { scratchWrite });
				expect(isToolVisibleUnderGrant(resolver, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(true);
				expect(resolverCanProvideResearchEvidence(resolver, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);

				const inside = authorizeToolOperation(
					resolver,
					{ path: join(scratchDirectory, "notes", "plan.md") },
					RESEARCH_OPERATION_GRANT_PROFILE,
				);
				expect(inside).toMatchObject({ allowed: true, resolution: { capabilities: ["scratch.write"] } });
				expect(operationProvidesResearchEvidence(inside.resolution)).toBe(false);

				for (const path of [
					"README.md",
					scratchDirectory,
					join(scratchDirectory, "..", "output", "x"),
					`${scratchDirectory}-sibling/x`,
					"",
					42,
					undefined,
				]) {
					expect(authorizeToolOperation(resolver, { path }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
						allowed: false,
						missingCapabilities: ["workspace.write"],
					});
				}
			}
			// A relative path resolves against the tools' directory.
			const inScratch = getTrustedToolOperationResolver("write", {
				scratchWrite: { ...scratchWrite, cwd: scratchDirectory },
			});
			expect(inScratch?.resolve({ path: "note.md" })).toEqual({ kind: "resolved", capabilities: ["scratch.write"] });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("gives run_code no capabilities of its own, advertised or resolved", () => {
		const runCode = getTrustedToolOperationResolver("run_code");
		// What a script can reach depends on the session's active tools, so the resolver shows it under no profile.
		expect(runCode?.advertisedCapabilitySets).toEqual([]);
		expect(isToolVisibleUnderGrant(runCode, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		expect(resolverCanProvideResearchEvidence(runCode, RESEARCH_OPERATION_GRANT_PROFILE)).toBe(false);
		const decision = authorizeToolOperation(runCode, { code: "return 1" }, RESEARCH_OPERATION_GRANT_PROFILE);
		expect(decision).toMatchObject({
			allowed: true,
			resolution: { kind: "resolved", capabilities: [] },
			missingCapabilities: [],
		});
		// The script itself reads nothing; only its nested reads, authorized as their own calls, count as research.
		expect(operationProvidesResearchEvidence(decision.resolution)).toBe(false);
	});

	it("resolves parameter-sensitive LSP and inspection operations", () => {
		const lsp = getTrustedToolOperationResolver("lsp");
		for (const action of ["status", "diagnostics"]) {
			expect(authorizeToolOperation(lsp, { action }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
				allowed: true,
				resolution: { capabilities: ["workspace.read"] },
			});
		}
		for (const action of ["rename", "fix"]) {
			expect(authorizeToolOperation(lsp, { action }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
				allowed: false,
				missingCapabilities: ["workspace.write"],
			});
		}
		expect(authorizeToolOperation(lsp, { action: "future-action" }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
			allowed: false,
			resolution: { kind: "unknown" },
		});

		const inspect = getTrustedToolOperationResolver("inspect");
		expect(
			authorizeToolOperation(inspect, { operation: "git.log", args: ["-n", "5"] }, RESEARCH_OPERATION_GRANT_PROFILE),
		).toMatchObject({
			allowed: true,
			resolution: { capabilities: ["workspace.read", "process.inspect"] },
		});
		expect(
			authorizeToolOperation(
				inspect,
				{ operation: "gh.issue.view", args: ["123"] },
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({
			allowed: true,
			resolution: { capabilities: ["network.read", "process.inspect"] },
		});
		expect(
			authorizeToolOperation(
				inspect,
				{ operation: "git.diff", args: ["--output=stolen.patch"] },
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({ allowed: false, resolution: { kind: "unknown" } });
	});

	it("maps every MCP gateway action and requires host trust evidence for reads", () => {
		const mcp = getTrustedToolOperationResolver("mcp", { integrationReadAuthority: createIntegrationAuthority() });
		for (const action of ["status", "list_servers", "search"]) {
			expect(authorizeToolOperation(mcp, { action }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
				allowed: true,
				resolution: { capabilities: ["integration.discover"] },
			});
		}
		const readCache = authorizeToolOperation(mcp, { action: "read_cache" }, RESEARCH_OPERATION_GRANT_PROFILE);
		expect(readCache).toMatchObject({
			allowed: true,
			resolution: { capabilities: ["integration.discover"] },
		});
		expect(operationProvidesResearchEvidence(readCache.resolution)).toBe(false);
		for (const action of ["connect", "describe", "list_tools"]) {
			expect(
				authorizeToolOperation(mcp, { action, server: "trusted" }, RESEARCH_OPERATION_GRANT_PROFILE),
			).toMatchObject({ allowed: true });
			expect(
				authorizeToolOperation(mcp, { action, server: "other" }, RESEARCH_OPERATION_GRANT_PROFILE),
			).toMatchObject({ allowed: false, resolution: { kind: "unknown" } });
		}
		const resourcesOnly = getTrustedToolOperationResolver("mcp", {
			integrationReadAuthority: {
				hasTrustedReads: (serverId) => serverId === "resources",
				hasTrustedToolReads: () => false,
				hasTrustedResourceReads: (serverId) => serverId === "resources",
				isTrustedToolRead: () => false,
			},
		});
		expect(
			authorizeToolOperation(
				resourcesOnly,
				{ action: "connect", server: "resources" },
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({ allowed: true });
		expect(
			authorizeToolOperation(
				resourcesOnly,
				{ action: "list_tools", server: "resources" },
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({ allowed: false, resolution: { kind: "unknown" } });

		for (const action of ["list_resources", "read_resource"]) {
			expect(
				authorizeToolOperation(mcp, { action, server: "trusted" }, RESEARCH_OPERATION_GRANT_PROFILE),
			).toMatchObject({ allowed: true });
			expect(
				authorizeToolOperation(mcp, { action, server: "other" }, RESEARCH_OPERATION_GRANT_PROFILE),
			).toMatchObject({ allowed: false });
		}
		expect(
			authorizeToolOperation(
				mcp,
				{ action: "call", server: "trusted", tool: "read_issue" },
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({ allowed: true });
		expect(
			authorizeToolOperation(
				mcp,
				{ action: "call", server: "trusted", tool: "update_issue" },
				RESEARCH_OPERATION_GRANT_PROFILE,
			),
		).toMatchObject({ allowed: false, resolution: { kind: "unknown" } });

		for (const action of [
			"disconnect",
			"set_enabled",
			"auth",
			"poll_auth",
			"cancel_auth",
			"logout",
			"list_prompts",
			"get_prompt",
		]) {
			expect(
				authorizeToolOperation(mcp, { action, server: "trusted" }, RESEARCH_OPERATION_GRANT_PROFILE),
			).toMatchObject({ allowed: false });
		}
		expect(authorizeToolOperation(mcp, { action: "future" }, RESEARCH_OPERATION_GRANT_PROFILE)).toMatchObject({
			allowed: false,
			resolution: { kind: "unknown" },
		});
	});
});
