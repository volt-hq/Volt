import assert from "node:assert/strict";
import { it } from "node:test";
import { compositeLayoutLine } from "../src/line-compositor.ts";
import { decorateCells, extractSegments, sliceByColumn, visibleWidth, wrapTextWithAnsi } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

it("restores the original underline, intensity and inverse before adjacent text", async () => {
	for (const [sgr, on, off] of [
		["21", 7, 27],
		["1;21", 7, 27],
		["21;1", 7, 27],
		["1;21;24", 4, 24],
		["1;21;24;21", 7, 27],
		["4:3;58;2;4;7;24", 7, 27],
		["7;4:2", 27, 7],
		["4:3;4:0", 4, 24],
		["38;2;7;21;4", 4, 24],
		["7;4;;31", 4, 24],
	] as const) {
		const style = `\x1b[${sgr}m`;
		const output = decorateCells(`${style}AB`, [{ start: 0, end: 1, style: "hover" }]);
		assert.equal(output, `${style}\x1b[${on}mA\x1b[${off}mB`, sgr);
		const terminal = new VirtualTerminal(8, 2);
		terminal.write(`${output}\x1b[0m${style}C`);
		await terminal.flush();
		assert.deepEqual(terminal.getCellStyle(1, 0), terminal.getCellStyle(2, 0), sgr);
	}
});

it("re-evaluates emphasis after a reset without reopening OSC 8 or splitting a wide glyph", () => {
	const open = "\x1b]8;id=one;https://example.org/\x1b\\";
	const close = "\x1b]8;;\x1b\\";
	const line = `${open}\x1b[4:3;7m界\x1b[mAB${close}`;
	assert.equal(
		decorateCells(line, [{ start: 0, end: 3, style: "hover" }]),
		`${open}\x1b[4:3;7m\x1b[27m界\x1b[7m\x1b[m\x1b[4mA\x1b[24mB${close}`,
	);
	assert.equal(decorateCells(line, [{ start: 1, end: 2, style: "hover" }]), line);
});

it("restores the same ordered SGR state after wrapping, slicing and an overlay cut", () => {
	for (const [source, active] of [
		["53", "53"],
		["53;55", ""],
		["5;6", "6"],
		["6;5", "5"],
		["6;25", ""],
		["53;6;25", "53"],
		["53;6;55", "6"],
		["21", "21"],
		["1;21", "1;21"],
		["21;1", "21;1"],
		["1;21;22", "21"],
		["1;21;24", "1;21;24"],
		["21;24", ""],
		["4:3;7;22", "4:3;7"],
		["4;7;4:0", "7"],
		["4:2;24;27", ""],
		["2;4;7;27", "2;4"],
		["1;4;;7", "7"],
		["7;4:2;0", ""],
		["38;2;4;7;0;48:2::1:2:3;58;5;21", "38;2;4;7;0;48:2::1:2:3;58;5;21"],
		["38:5:4;48;5;1;58:2::0:7:21;39;49", "58:2::0:7:21"],
		["58;2;1;4;7;59;31;44;39", "44"],
	] as const) {
		const line = `\x1b[${source}mAB`;
		const suffix = active ? `\x1b[${active}mB` : "B";
		assert.equal(wrapTextWithAnsi(line, 1)[1], suffix, source);
		assert.equal(extractSegments(line, 0, 1, 1).after, suffix, source);
		assert.equal(sliceByColumn(line, 1, 1), suffix, source);
		assert.ok(compositeLayoutLine(line, "x", 0, 1, 2).endsWith(suffix), source);
	}
});

it("does not reintroduce rapid blink after a selective reset at a wrap", () => {
	assert.equal(wrapTextWithAnsi("\x1b[6mA\x1b[25mB", 1)[1], "B");
});

it("keeps OSC 8 parameters and terminators independent of SGR at a column cut", () => {
	for (const terminator of ["\x07", "\x1b\\"]) {
		const open = `\x1b]8;id=one;https://example.org/a;b${terminator}`;
		const close = `\x1b]8;;${terminator}`;
		for (const text of ["A", "界", "\t", "a\u0301"]) {
			const width = visibleWidth(text);
			const prefix = `\x1b[4m${open}${text}\x1b[m`;
			assert.equal(sliceByColumn(`${prefix}${close}B`, width, 1), "B");
			assert.equal(sliceByColumn(`${prefix}B${close}`, width, 2), `${open}B${close}`);
			assert.equal(extractSegments(`${prefix}B${close}`, 0, width, 2).after, `${open}B${close}`);
		}
	}
});
