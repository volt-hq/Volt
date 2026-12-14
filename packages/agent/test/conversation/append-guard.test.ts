import { expect, it, vi } from "vitest";
import { deferred, openConversation, readLog } from "./conversation-test-utils.ts";

const entry = [{ type: "custom", payload: { customType: "guarded" } }];

it("checks just the guarded write after earlier commits and never publishes a vetoed batch", async () => {
	const { conversation, log, events } = await openConversation({ withModel: false });
	const started = deferred();
	const release = deferred();
	const append = log.append.bind(log);
	vi.spyOn(log, "append").mockImplementationOnce(async (batch) => {
		started.resolve();
		await release.promise;
		return append(batch);
	});
	const earlier = conversation.setName("before");
	await started.promise;
	let allowed = true;
	const guard = vi.fn(() => allowed);
	const queued = conversation.append(entry, guard);
	const later = conversation.setName("after");
	allowed = false;
	release.resolve();
	await expect(queued).rejects.toMatchObject({ code: "commit_rolled_back" });
	await Promise.all([earlier, later]);
	expect(guard).toHaveBeenCalledTimes(1);
	expect((await readLog(log)).map((item) => item.type)).toEqual(["session_info", "session_info"]);
	expect(conversation.state.ordinal).toBe(2);
	expect(events.filter((event) => event.type === "committed")).toHaveLength(2);
	allowed = true;
	await expect(conversation.append(entry, guard)).resolves.toMatchObject([{ ordinal: 3 }]);
});

it("does not treat a throwing guard as a failed log or accept truthy non-booleans", async () => {
	const { conversation, log } = await openConversation({ withModel: false });
	const error = new Error("denied");
	await expect(
		conversation.append(entry, () => {
			throw error;
		}),
	).rejects.toBe(error);
	await expect(conversation.append(entry, () => JSON.parse('"true"'))).rejects.toMatchObject({
		code: "commit_rolled_back",
	});
	expect(log.head()).toBe(0);
	await expect(conversation.append(entry)).resolves.toMatchObject([{ ordinal: 1 }]);
});
