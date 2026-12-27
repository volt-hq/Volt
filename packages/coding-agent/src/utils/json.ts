/** A JSON file's read or syntax error without V8's excerpts, which can include credentials. */
export function jsonFileErrorReason(error: unknown): string {
	if (!(error instanceof SyntaxError)) return error instanceof Error ? error.message : String(error);
	const { message } = error;
	if (message.startsWith("Unexpected token")) {
		const location = message.match(/ at position \d+(?: \(line \d+ column \d+\))?$/)?.[0] ?? "";
		return `Unexpected token in JSON${location}`;
	}
	return message.endsWith(" is not valid JSON") ? "Invalid JSON" : message;
}

/** Blank `//` comments and trailing commas without moving JSON.parse diagnostics or changing strings. */
export function stripJsonComments(input: string): string {
	const json = input.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*/g, (token) =>
		token[0] === '"' ? token : " ".repeat(token.length),
	);
	return json.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (token, offset: number) => {
		if (token !== ",") return token;
		// A comma where a member or value is missing, as in {,} or [,], isn't trailing.
		let previous = offset - 1;
		while (previous >= 0 && /\s/.test(json[previous])) previous--;
		return previous >= 0 && !"[{,:".includes(json[previous]) ? " " : ",";
	});
}

/** `T` with each property that may be `undefined` made optional and its `undefined` removed from the type. */
export type OmitUndefined<T> = {
	[K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
	[K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/**
 * A shallow copy of `value` without its `undefined` properties. Volt's JSON data contract has no
 * `undefined`, so a value that may be absent is omitted rather than stored as `undefined`.
 */
export function omitUndefined<T extends object>(value: T): OmitUndefined<T> {
	return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as OmitUndefined<T>;
}
