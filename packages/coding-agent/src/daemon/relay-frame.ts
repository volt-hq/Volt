import type { ControlRelayFrame, ControlRelayOutcome } from "@hansjm10/volt-protocol";
import { intentRegistry } from "../core/protocol/intents/index.ts";
import type { IntentContext } from "../core/protocol/intents/types.ts";
import { queryRegistry } from "../core/protocol/queries/index.ts";
import { queryErrorReason, rejectionReason } from "../core/protocol/server/connection.ts";

/** Use the same admission, execution and error mapping as a directly served phone stream. */
export async function dispatchRelayFrame(ctx: IntentContext, frame: ControlRelayFrame): Promise<ControlRelayOutcome> {
	if (frame.type === "query") {
		try {
			const data = await queryRegistry.runFrame(ctx, frame.query, frame.params);
			return { type: "result", queryId: frame.queryId, data };
		} catch (error) {
			return { type: "query_error", queryId: frame.queryId, reason: queryErrorReason(error) };
		}
	}
	try {
		const invocation = await intentRegistry.invokeFrame(ctx, frame.type, frame.input);
		return {
			type: "accepted",
			intentId: frame.intentId,
			ordinals: invocation.ordinals,
			...(invocation.result === undefined ? {} : { result: invocation.result }),
		};
	} catch (error) {
		return { type: "rejected", intentId: frame.intentId, reason: rejectionReason(error) };
	}
}
