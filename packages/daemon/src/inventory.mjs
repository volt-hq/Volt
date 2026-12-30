// Embedded after INVENTORY_CONTEXT in store.rs. Only a cache miss runs a
// probe. Rust supplies the context, not a device or a previous caller.
import { join } from "node:path";
import { RpcAgentOptionsSchema, RpcExtensionInventorySchema } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { AuthStorage } from "./src/core/auth-storage.ts";
import { remoteExtensionInventoryView, standardReviewOptions } from "./src/core/extensions/inventory.ts";
import { ModelRegistry } from "./src/core/model-registry.ts";
import { REMOTE_PROFILE_LIMITS, REMOTE_PROJECTION_BOUNDS } from "./src/core/protocol/profiles.ts";
import { createRemoteRedactor } from "./src/core/protocol/remote-redaction.ts";
import { createIrohRemoteAgentOptions } from "./src/core/remote/iroh/agent-options.ts";
import { EXTENSION_INVENTORY_TIMEOUT_MS, ExtensionInventoryService } from "./src/daemon/extension-inventory.ts";
import { workspaceStreamRedaction } from "./src/daemon/remote-intents.ts";
import { ProcessWorkerLauncher } from "./src/daemon/worker-launcher.ts";

process.execArgv = ["--conditions=volt-source"];
const { query, queryId, workspaceName, workspaceGeneration, projectTrusted, profile } = input;

function checkContext() {
	const current = inventoryContext();
	if (current.projectTrusted !== projectTrusted || current.profile !== profile) {
		throw new Error("Inventory context changed");
	}
}

async function extensions() {
	// Only the one-shot probe runs extension factories. Its private result pipe,
	// output cap, deadline and process-tree cleanup are the source worker's.
	const launcher = new ProcessWorkerLauncher();
	const inventories = new ExtensionInventoryService({
		agentDir,
		launch: (request) => {
			if (request.root !== root) throw new Error("Project moved");
			checkContext();
			return launcher.launchExtensionInventory(request);
		},
	});
	// The launcher unrefs its child and deadline because the TypeScript daemon
	// has a listener. Keep this one-shot process alive until exit is observed.
	const hold = setTimeout(() => inventories.dispose(), EXTENSION_INVENTORY_TIMEOUT_MS + 1000);
	// Rust drops this pipe on shutdown, a trust transition, or revocation of
	// all grants sharing the probe. The launcher owns its process tree.
	lines.once("close", () => inventories.dispose());
	try {
		if (lines.closed) throw new Error("Inventory withdrawn");
		const inventory = await inventories.get({
			workspaceName, workspaceGeneration, root, projectTrusted, profile: profile ?? undefined,
		});
		checkContext();
		if (inventory.projectTrusted !== projectTrusted) throw new Error("Invalid inventory");
		return {
			workspaceName,
			...remoteExtensionInventoryView(inventory),
			...standardReviewOptions(projectTrusted),
		};
	} finally {
		clearTimeout(hold);
		inventories.dispose();
	}
}

async function read() {
	const options = query === "agent_options";
	if (!options && query !== "extension_inventory") throw new Error("Unknown inventory");
	const redactor = createRemoteRedactor({
		...REMOTE_PROFILE_LIMITS,
		...REMOTE_PROJECTION_BOUNDS,
		...workspaceStreamRedaction(options ? "agent_options" : "extensions", workspace, agentDir),
	});
	let data;
	if (options) {
		// The built-in catalog and models.json only, never an extension's provider.
		const { settingsManager } = inventoryContext();
		const auth = AuthStorage.create(join(agentDir, "auth.json"));
		const modelRegistry = ModelRegistry.create(auth, join(agentDir, "models.json"));
		try {
			data = await createIrohRemoteAgentOptions(workspaceName, { modelRegistry, settingsManager }, AbortSignal.timeout(25_000));
		} catch (error) {
			if (error instanceof Error && error.message === "No authenticated models are available for agent configuration") {
				return { error: "no_models" };
			}
			throw error;
		}
	} else {
		data = await extensions();
	}
	const frame = redactor.redact({ type: "result", queryId, data }, query);
	if (frame.type === "query_error") return { error: "too_large" };
	const schema = options ? RpcAgentOptionsSchema : RpcExtensionInventorySchema;
	if (frame.type !== "result" || !Compile(schema).Check(frame.data)) throw new Error("Invalid inventory result");
	return frame.data;
}

try {
	process.stdout.write(JSON.stringify(await read()));
} finally {
	lines.close();
	process.stdin.destroy();
}
