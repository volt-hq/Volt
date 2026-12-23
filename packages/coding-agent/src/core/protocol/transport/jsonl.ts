import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Serialize a single strict JSONL record.
 *
 * Framing is LF-only. Payload strings may contain other Unicode separators such as
 * U+2028 and U+2029. Clients must split records on `\n` only.
 *
 * Text cut inside an emoji holds a surrogate without its partner, in a value or
 * an object key. `JSON.stringify` escapes it (`\ud83d`), and some JSON parsers
 * reject the whole record for that escape, so U+FFFD is written in its place.
 * Whole pairs are never escaped, so every such escape is an unpaired surrogate;
 * text that only spells one has its backslash escaped (`\\ud83d`) and is kept.
 */
export function serializeJsonLine(value: unknown): string {
	// A run of backslashes is matched from its start, to tell escaped backslashes from the one that starts the escape.
	return `${JSON.stringify(value)}\n`.replace(/(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/g, "$1\ufffd");
}

/**
 * Attach an LF-only JSONL reader to a stream.
 *
 * This intentionally does not use Node readline. Readline splits on additional
 * Unicode separators that are valid inside JSON strings and therefore does not
 * implement strict JSONL framing.
 */
export function attachJsonlLineReader(stream: Readable, onLine: (line: string) => void): () => void {
	const decoder = new StringDecoder("utf8");
	// The unfinished record, joined only when it ends: searching or joining it on every chunk is quadratic.
	let fragments: string[] = [];

	const emitLine = (lastFragment: string) => {
		fragments.push(lastFragment);
		const line = fragments.join("");
		fragments = [];
		onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	};

	const onData = (chunk: string | Buffer) => {
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		let start = 0;
		let newlineIndex = text.indexOf("\n");
		while (newlineIndex !== -1) {
			emitLine(text.slice(start, newlineIndex));
			start = newlineIndex + 1;
			newlineIndex = text.indexOf("\n", start);
		}
		if (start < text.length) {
			fragments.push(text.slice(start));
		}
	};

	const onEnd = () => {
		const text = decoder.end();
		if (fragments.length > 0 || text.length > 0) {
			emitLine(text);
		}
	};

	stream.on("data", onData);
	stream.on("end", onEnd);

	return () => {
		stream.off("data", onData);
		stream.off("end", onEnd);
	};
}
