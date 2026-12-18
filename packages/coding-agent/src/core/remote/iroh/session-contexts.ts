import {
	type RpcGitContext,
	type RpcSessionChangeContext,
	type RpcSessionCheckoutContext,
	RpcSessionContextSchema,
	type RpcSessionRuntime,
} from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { SessionManager } from "../../session-manager.ts";

export interface IrohRemoteSessionContext {
	sessionId: string;
	startingGitContext: RpcGitContext | null;
	changeContext: RpcSessionChangeContext | null;
	checkoutContext: RpcSessionCheckoutContext | null;
	/** The worker hosting the session; null when none hosts it. */
	runtime: RpcSessionRuntime | null;
}

export interface IrohRemoteSessionContextsRpcBackend {
	getSessionContexts(workspaceName: string, sessionIds: readonly string[]): Promise<IrohRemoteSessionContext[]>;
}

export function createIrohRemoteSessionContextsRpcBackend(options: {
	workspaceName: string;
	sessionDirectory: string;
	/** Which of `sessionIds` the workspace owns in `sessionDirectory`: only those get contexts. */
	ownedSessionIds(sessionIds: readonly string[]): Promise<ReadonlySet<string>>;
	getChangeContext(sessionId: string): RpcSessionChangeContext | undefined;
	getCheckoutContext(sessionId: string): RpcSessionCheckoutContext | undefined;
	/** The worker hosting each session of the workspace a worker hosts, read once per answer. */
	listRuntimes(): ReadonlyMap<string, RpcSessionRuntime>;
}): IrohRemoteSessionContextsRpcBackend {
	return {
		getSessionContexts: async (workspaceName, sessionIds) => {
			if (workspaceName !== options.workspaceName) {
				throw new Error("Session context workspace mismatch");
			}
			const owned = await options.ownedSessionIds(sessionIds);
			// The host of a conversation records its starting Git context in its log.
			const startingContexts = await SessionManager.readStartingGitContexts(
				options.sessionDirectory,
				sessionIds.filter((sessionId) => owned.has(sessionId)),
			);
			const runtimes = options.listRuntimes();
			return sessionIds.map((sessionId) => ({
				sessionId,
				startingGitContext: startingContexts.get(sessionId) ?? null,
				changeContext: (owned.has(sessionId) ? options.getChangeContext(sessionId) : undefined) ?? null,
				checkoutContext:
					(owned.has(sessionId) && runtimes.has(sessionId) ? options.getCheckoutContext(sessionId) : undefined) ??
					null,
				runtime: (owned.has(sessionId) ? runtimes.get(sessionId) : undefined) ?? null,
			}));
		},
	};
}

const SESSION_CONTEXT_VALIDATOR = Compile(RpcSessionContextSchema);

/** Whether `contexts` answer `sessionIds`, one valid context per id, in order. */
export function isIrohRemoteSessionContextsAnswer(
	sessionIds: readonly string[],
	contexts: readonly IrohRemoteSessionContext[],
): boolean {
	return (
		contexts.length === sessionIds.length &&
		contexts.every(
			(context, index) => context.sessionId === sessionIds[index] && SESSION_CONTEXT_VALIDATOR.Check(context),
		)
	);
}
