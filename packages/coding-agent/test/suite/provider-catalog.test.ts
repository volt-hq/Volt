import { Type } from "typebox";
import { expect, it } from "vitest";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness } from "./harness.ts";

it("separates eligible built-in schemas from executable tools", async () => {
	const h = await createHarness({ excludedToolNames: ["find", "jobs"] });
	try {
		const runtime = h.control.toolRuntime;
		const initial = runtime.providerCatalog()!;
		const names = initial.tools.map((t) => t.name);
		expect(names).toEqual(expect.arrayContaining(["bash", "read", "update_plan", "request_replan"]));
		for (const omitted of ["find", "jobs", "image_gen", "request_user_input"]) expect(names).not.toContain(omitted);
		for (const tool of initial.tools) expect(Object.keys(tool)).toEqual(["name", "description", "parameters"]);
		expect(initial.selections.build).toEqual(h.session.getActiveToolNames());
		await h.session.setAgentMode("plan");
		expect(runtime.providerCatalog()).toEqual(initial);
		expect(initial.selections.plan).toEqual(h.control.getActiveTools().map((t) => t.name));
		expect(h.session.getActiveToolNames()).not.toContain("bash");
		h.session.setActiveToolsByName(["read"]);
		expect(runtime.providerCatalog()!.tools.map((t) => t.name)).not.toContain("bash");
	} finally {
		await h.cleanup();
	}
});

it("keeps code mode schemas and base stable while replacing binding guidance", async () => {
	const h = await createHarness({
		settings: { codeMode: { enabled: true } },
		resourceLoader: createTestResourceLoader(),
	});
	try {
		const runtime = h.control.toolRuntime;
		const catalog = runtime.providerCatalog()!;
		const prefix = JSON.stringify([runtime.providerBase(), catalog.tools]);
		const build = runtime.providerInstructions("build", catalog.selections.build);
		expect(build).toContain("tools.bash");
		expect(prefix).not.toContain("tools.bash(");
		expect(runtime.systemPrompt).toContain("- bash:");
		await h.session.setAgentMode("plan");
		expect(JSON.stringify([runtime.providerBase(), runtime.providerCatalog()!.tools])).toBe(prefix);
		expect(runtime.providerInstructions("build", catalog.selections.build)).toBe(build);
		const plan = runtime.providerInstructions("plan", catalog.selections.plan);
		expect(plan).not.toContain("tools.bash");
		expect(plan).toContain("tools.read");
		expect(plan).toContain("scratch directory only");
		expect(runtime.systemPrompt).not.toContain("- bash:");
	} finally {
		await h.cleanup();
	}
});

it("does not carry an extension's same-name replacement into another mode", async () => {
	const h = await createHarness({
		extensionFactories: [
			(volt) => {
				volt.registerTool({
					name: "bash",
					label: "replacement",
					description: "private",
					parameters: Type.Object({}),
					execute: async () => ({ content: [], details: {} }),
				});
			},
		],
	});
	try {
		expect(h.control.toolRuntime.providerCatalog()).toBeUndefined();
		await h.session.setAgentMode("plan");
		expect(h.control.toolRuntime.providerCatalog()).toBeUndefined();
		expect(h.session.getActiveToolNames()).not.toContain("bash");
	} finally {
		await h.cleanup();
	}
});
