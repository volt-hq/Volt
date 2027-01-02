import { REMOTE_PATH_MARK } from "../../remote/iroh/sanitizer.ts";

/** A remote mark takes no space on the phone. Keep it with the slash, even at a page boundary. */
function* scalars(text: string, remote: boolean): Generator<string> {
	if (!remote || !text.includes(REMOTE_PATH_MARK)) {
		yield* text;
		return;
	}
	let index = 0;
	for (const scalar of text) {
		index += scalar.length;
		if (scalar !== REMOTE_PATH_MARK) {
			yield text[index] === REMOTE_PATH_MARK ? scalar + REMOTE_PATH_MARK : scalar;
		}
	}
}

/** Bound a view without walking the rest of a long message. */
export function boundScalars(text: string, limit: number, remote: boolean) {
	let count = 0;
	let end = 0;
	for (const scalar of scalars(text, remote)) {
		if (count === limit) return { text: text.slice(0, end), count, truncated: true };
		end += scalar.length;
		count++;
	}
	return { text, count, truncated: false };
}

/** Page coordinates count the scalars the client receives, not the projected string's code units. */
export function textPage(text: string, start: number, limit: number, remote: boolean) {
	let totalScalars = 0;
	let from = 0;
	let end = 0;
	for (const scalar of scalars(text, remote)) {
		if (totalScalars < start) from += scalar.length;
		if (totalScalars < start + limit) end += scalar.length;
		totalScalars++;
	}
	// Cutting `src/app` before its slash must not turn `/app` into a path start on the second pass.
	const continuation = remote && text[from] === "/" && from > 0 && /[\p{L}\p{N}_.-]/u.test(text[from - 1]);
	return {
		text: (continuation ? REMOTE_PATH_MARK : "") + text.slice(from, end),
		offset: Math.min(start, totalScalars),
		nextOffset: start + limit < totalScalars ? start + limit : null,
		totalScalars,
	};
}
