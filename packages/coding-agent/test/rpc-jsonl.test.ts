import { Readable } from "node:stream";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { attachJsonlLineReader, serializeJsonLine } from "../src/core/protocol/transport/jsonl.ts";

/** The lines received during each chunk, and last those received at the end. */
function linesPerEvent(chunks: readonly (string | Buffer)[]): string[][] {
	const stream = new Readable({ read() {} });
	let received: string[] = [];
	attachJsonlLineReader(stream, (line) => {
		received.push(line);
	});
	const emit = (event: "data" | "end", chunk?: string | Buffer) => {
		received = [];
		stream.emit(event, chunk);
		return received;
	};
	return [...chunks.map((chunk) => emit("data", chunk)), emit("end")];
}

describe("RPC JSONL framing", () => {
	test("serializes strict JSONL records without escaping Unicode separators", () => {
		const line = serializeJsonLine({ text: "a\u2028b\u2029c" });

		expect(line).toContain("a\u2028b\u2029c");
		expect(line.endsWith("\n")).toBe(true);
		expect(JSON.parse(line.trim())).toEqual({ text: "a\u2028b\u2029c" });
	});

	test("splits on LF only and preserves U+2028/U+2029 inside payloads", async () => {
		const lines: string[] = [];
		const stream = Readable.from([serializeJsonLine({ text: "a\u2028b\u2029c" })]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0])).toEqual({ text: "a\u2028b\u2029c" });
	});

	test("handles CRLF-delimited input", async () => {
		const lines: string[] = [];
		const stream = Readable.from([Buffer.from('{"a":1}\r\n{"b":2}\r\n')]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toEqual(['{"a":1}', '{"b":2}']);
	});

	test("emits a final line without trailing LF", async () => {
		const lines: string[] = [];
		const stream = Readable.from([Buffer.from('{"a":1}')]);

		const done = new Promise<void>((resolve) => {
			stream.on("end", resolve);
		});

		attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});

		await done;

		expect(lines).toEqual(['{"a":1}']);
	});

	test("reads the same lines however the bytes are split into chunks", () => {
		const piece = fc.constantFrom('{"a":1}', "x", "é", "€", "😀", "\u2028", "\u2029", "\r", "\n", "\r\n");
		fc.assert(
			fc.property(
				fc.array(piece, { maxLength: 24 }),
				fc.array(fc.nat({ max: 200 }), { maxLength: 12 }),
				(pieces, offsets) => {
					const text = pieces.join("");
					const expected = text.split("\n");
					if (expected.at(-1) === "") expected.pop();
					const lines = expected.map((line) => line.replace(/\r$/, ""));

					const bytes = Buffer.from(text);
					// Two equal cuts give an empty chunk.
					const cuts = offsets.map((offset) => offset % (bytes.length + 1)).sort((a, b) => a - b);
					const chunks = [0, ...cuts].map((start, index) => bytes.subarray(start, cuts[index]));

					expect(linesPerEvent([bytes]).flat()).toEqual(lines);
					expect(linesPerEvent(chunks).flat()).toEqual(lines);
					expect(linesPerEvent(Array.from(bytes, (byte) => Buffer.of(byte))).flat()).toEqual(lines);
				},
			),
			{ numRuns: 500 },
		);
	});

	test.each([
		{ input: "a", lines: ["a"] },
		{ input: "a\r", lines: ["a"] },
		{ input: "a\r\r\n", lines: ["a\r"] },
		{ input: "\n\n", lines: ["", ""] },
		{ input: "\r\n", lines: [""] },
		{ input: "\r", lines: [""] },
		{ input: "", lines: [] },
	])("reads $input as $lines", ({ input, lines }) => {
		expect(linesPerEvent([Buffer.from(input)]).flat()).toEqual(lines);
	});

	test("delivers lines in order, within the chunk that completes them", () => {
		expect(linesPerEvent(['{"a":1}\n{"b"', ":2}", "\r", '\n\n{"c":3}\n'])).toEqual([
			['{"a":1}'],
			[],
			[],
			['{"b":2}', "", '{"c":3}'],
			[],
		]);
	});

	test("removes both listeners when detached", () => {
		const stream = new Readable({ read() {} });
		const listenerCounts = () => [stream.listenerCount("data"), stream.listenerCount("end")];
		const before = listenerCounts();
		const lines: string[] = [];

		const detach = attachJsonlLineReader(stream, (line) => {
			lines.push(line);
		});
		stream.emit("data", '{"a"');
		detach();

		expect(listenerCounts()).toEqual(before);
		stream.emit("data", ":1}\n");
		stream.emit("end");
		expect(lines).toEqual([]);
	});
});
