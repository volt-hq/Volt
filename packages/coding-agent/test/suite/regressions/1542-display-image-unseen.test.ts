import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	createFauxProvider,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
} from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../../src/config.ts";
import type { ConversationHost } from "../../../src/core/host/conversation-host.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { restoreStdout } from "../../../src/core/output-guard.ts";
import { stopThemeWatcher } from "../../../src/core/theme/runtime.ts";
import { main } from "../../../src/main.ts";
import { registerOnCreatedModelRegistries } from "../../utilities.ts";

// RPC mode serves the process's stdio until it closes. One prompt shows what its conversation offers the model.
vi.mock("../../../src/modes/rpc/rpc-mode.ts", () => ({
	runRpcMode: async (host: ConversationHost, conversation: HostedConversation) => {
		await conversation.session.prompt("Show the screenshot");
		await host.close(conversation);
	},
}));

/** A 1x1 PNG. */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

/**
 * #1542: `volt -p` offered display_image, though text output never shows an
 * image: the call succeeded, and the model told the user it had shown it.
 */
describe("#1542 display_image is offered only in the modes that show its images", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		// The system prompt names the working directory, so its name must not hold the tool's.
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-1542-")));
		cwd = join(root, "project");
		agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	/** Run the CLI with `args` until the model gave `responses`: what its first request held, and what the CLI wrote. */
	async function run(
		args: string[],
		responses: [AssistantMessage, ...AssistantMessage[]] = [fauxAssistantMessage("done")],
	): Promise<{ tools: string[]; systemPrompt: string; stdout: string; errors: unknown[][] }> {
		const faux = createFauxProvider();
		const model = faux.getModel();
		const [first, ...rest] = responses;
		let tools: string[] = [];
		let systemPrompt = "";
		const steps: FauxResponseStep[] = [
			(context) => {
				tools = (context.tools ?? []).map((tool) => tool.name);
				systemPrompt = context.systemPrompt ?? "";
				return first;
			},
			...rest,
		];
		faux.setResponses(steps);
		writeFileSync(
			join(agentDir, "models.json"),
			`${JSON.stringify({
				providers: {
					[model.provider]: {
						api: faux.api,
						apiKey: "faux-key",
						baseUrl: "http://localhost:0",
						models: faux.models,
					},
				},
			})}\n`,
		);
		vi.stubEnv("HOME", root);
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv(ENV_SESSION_DIR, join(root, "sessions"));
		vi.stubEnv("VOLT_PROFILE", "");
		vi.stubEnv("VOLT_OFFLINE", "1");
		vi.stubEnv("VOLT_SKIP_VERSION_CHECK", "1");
		// The CLI builds its own registry; stream the faux models through it.
		const registrySpy = registerOnCreatedModelRegistries(faux);
		let stdout = "";
		const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCallback, callback) => {
			stdout += String(chunk);
			// The CLI waits for each write's callback before it ends.
			(typeof encodingOrCallback === "function" ? encodingOrCallback : callback)?.();
			return true;
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const previousCwd = process.cwd();
		const previousExitCode = process.exitCode;
		const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		try {
			process.chdir(cwd);
			Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
			await main([
				...args,
				"--offline",
				"--no-session",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--provider",
				model.provider,
				"--model",
				model.id,
				"--api-key",
				"faux-key",
				"Show the screenshot",
			]);
			expect(process.exitCode).not.toBe(1);
			expect(faux.getPendingResponseCount()).toBe(0);
			return { tools, systemPrompt, stdout, errors: [...errorSpy.mock.calls] };
		} finally {
			restoreStdout();
			stopThemeWatcher();
			process.chdir(previousCwd);
			process.exitCode = previousExitCode;
			if (stdinDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
			else Reflect.deleteProperty(process.stdin, "isTTY");
			stdoutSpy.mockRestore();
			errorSpy.mockRestore();
			registrySpy.mockRestore();
		}
	}

	it("withholds it, and only it, from text print mode", async () => {
		const json = await run(["--mode", "json"]);
		const print = await run(["--print"]);

		expect(json.tools).toContain("display_image");
		expect(json.systemPrompt).toContain("display_image");
		expect(json.tools).toContain("present");
		expect(print.tools).toEqual(json.tools.filter((name) => name !== "display_image" && name !== "present"));
		expect(print.systemPrompt).not.toContain("- present:");
		expect(print.systemPrompt).not.toContain("display_image");
		expect(print.stdout).toBe("done\n");
	});

	it("does not bring it back for --tools, and reports no error", async () => {
		const print = await run(["--print", "--tools", "read,display_image,present"]);

		expect(print.tools).toEqual(["read"]);
		expect(print.systemPrompt).not.toContain("display_image");
		expect(print.errors).toEqual([]);
	});

	it("keeps what --exclude-tools names excluded beside it", async () => {
		const all = await run(["--print"]);
		const print = await run(["--print", "--exclude-tools", "bash"]);

		expect(all.tools).toContain("bash");
		expect(print.tools).toEqual(all.tools.filter((name) => name !== "bash"));
		expect(print.tools).not.toContain("display_image");
	});

	it("writes the image of a call in JSON mode", async () => {
		writeFileSync(join(cwd, "shot.png"), Buffer.from(PNG_BASE64, "base64"));
		const json = await run(
			["--mode", "json"],
			[
				fauxAssistantMessage(fauxToolCall("display_image", { paths: ["shot.png"] }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			],
		);

		expect(json.tools).toContain("display_image");
		expect(json.stdout).toContain(PNG_BASE64);
	});

	it("offers it in RPC mode", async () => {
		expect((await run(["--mode", "rpc"])).tools).toContain("display_image");
	});
});
