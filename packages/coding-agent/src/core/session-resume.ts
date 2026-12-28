/** `--session` treats a name ending in .jsonl as a snapshot to import, even when it is a stored ID. */
export function sessionResumeFlag(id: string): "--session" | "--session-id" {
	return id.endsWith(".jsonl") ? "--session-id" : "--session";
}
