import type { AgentContext, AgentTool } from "@hansjm10/volt-agent-core";
import type { ToolDefinition } from "@hansjm10/volt-coding-agent";
import { expectTypeOf, it } from "vitest";

it("allows SDK tools as extensions but requires context binding before extension tools enter the agent loop", () => {
	expectTypeOf<AgentTool>().toExtend<ToolDefinition>();
	expectTypeOf<ToolDefinition[]>().not.toExtend<AgentContext["tools"]>();
});
