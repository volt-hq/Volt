/**
 * Subagents a test holds, over the faux provider: the model of a conversation
 * starts them as one call, in the background unless the call says otherwise,
 * and each of them says what the test tells it to, until the test releases its
 * report or fails it.
 */

import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type JsonObject,
	type ProviderError,
} from "@hansjm10/volt-ai";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import type { SubagentDefinition } from "../../src/core/subagents/index.ts";

export function scout(): SubagentDefinition {
	const filePath = join("/tmp", "tui-status-agents", "scout.md");
	return {
		name: "scout",
		description: "scout description",
		systemPrompt: "scout system prompt",
		allowedSubagents: ["scout"],
		source: "project",
		sourceInfo: createSyntheticSourceInfo(filePath, {
			source: "local",
			scope: "project",
			baseDir: join(filePath, ".."),
		}),
		filePath,
	};
}

/** The confirmation token the subagent tool's preflight returned last in `context`. */
export function confirmation(context: Parameters<FauxResponseFactory>[0]): string {
	for (let index = context.messages.length - 1; index >= 0; index -= 1) {
		const message = context.messages[index];
		if (message?.role !== "toolResult" || message.toolName !== "subagent") continue;
		const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const token = /"confirm": "([^"]+)"/.exec(text)?.[1];
		if (token) return token;
	}
	throw new Error("Expected a subagent spawn confirmation in the preflight result");
}

/** What a held subagent answers next: something it says before it goes on, its report, which ends it, or a failure. */
type Answer = { readonly says: string } | { readonly fails: AssistantMessage } | "report";

/**
 * Subagents a test holds: each answers its report once its task is released, and stops when it is aborted. Until then
 * it says what the test lets it say.
 */
export function heldChildren(tasks: readonly string[]) {
	const children = new Map(
		tasks.map((task) => [task, { answers: [] as PromiseWithResolvers<Answer>[], given: 0, taken: 0 }]),
	);
	const answerAt = (answers: PromiseWithResolvers<Answer>[], index: number) => {
		answers[index] ??= Promise.withResolvers<Answer>();
		return answers[index];
	};
	const give = (task: string, answer: Answer): void => {
		const child = children.get(task);
		if (child) answerAt(child.answers, child.given++).resolve(answer);
	};
	return {
		release: (task: string) => give(task, "report"),
		/** Fail its request, after `content`: that ends it, unless Volt retries the `error`. */
		fail: (
			task: string,
			{
				content = [fauxText("")],
				error = { kind: "unknown", retryable: false, message: `No answer for ${task}` },
			}: { content?: AssistantMessage["content"]; error?: ProviderError } = {},
		) => give(task, { fails: fauxAssistantMessage(content, { stopReason: "error", error }) }),
		say: (task: string, text: string) => give(task, { says: text }),
		/** The answer of the child `context` is of; undefined for the parent's request. */
		answer: async (...[context, options]: Parameters<FauxResponseFactory>) => {
			const first = JSON.stringify(context.messages.find((message) => message.role === "user")?.content ?? "");
			const task = tasks.find((candidate) => first.includes(candidate));
			const child = task === undefined ? undefined : children.get(task);
			if (child === undefined) return undefined;
			const aborted = Promise.withResolvers<undefined>();
			options?.signal?.addEventListener("abort", () => aborted.resolve(undefined), { once: true });
			if (options?.signal?.aborted) aborted.resolve(undefined);
			const answer = await Promise.race([answerAt(child.answers, child.taken++).promise, aborted.promise]);
			if (answer === undefined || options?.signal?.aborted) {
				return fauxAssistantMessage("", { stopReason: "aborted" });
			}
			if (answer === "report") return fauxAssistantMessage(`Report of ${task}`);
			if ("fails" in answer) return answer.fails;
			// A tool call keeps the subagent's run going: its result asks for the next answer.
			return fauxAssistantMessage([fauxText(answer.says), fauxToolCall("ls", {})], { stopReason: "toolUse" });
		},
	};
}

/**
 * The answers of a model that starts `call` as a subagent call, in the background unless `call` says otherwise, and
 * then ends its turn, and of its held `children`. Parent and children take their answers from one queue, in any order: each answer comes from its context.
 */
export function delegating(call: JsonObject, children: ReturnType<typeof heldChildren>): FauxResponseFactory {
	return async (...request) => {
		const report = await children.answer(...request);
		if (report) return report;
		const [context] = request;
		const results = context.messages.filter((message) => message.role === "toolResult").length;
		if (results > 1) return fauxAssistantMessage("The work runs in the background.");
		const spawn = { background: true, ...call };
		return fauxAssistantMessage(
			fauxToolCall("subagent", results === 0 ? spawn : { ...spawn, confirm: confirmation(context) }),
			{ stopReason: "toolUse" },
		);
	};
}
