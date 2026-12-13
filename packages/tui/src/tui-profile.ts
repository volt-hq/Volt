import fs from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
	createHistogram,
	type Histogram,
	monitorEventLoopDelay,
	performance,
	type RecordableHistogram,
} from "node:perf_hooks";
import type { Terminal } from "./terminal.ts";
import type { TerminalProbe } from "./terminal-session.ts";
import type { TUI } from "./tui.ts";

// A loader may hold a proxy that follows the active renderer across mode changes.
export const tuiProfiles = new WeakMap<Terminal, TuiProfile>();
const LOOP_INTERVAL_MS = 10;

// The file outlives a renderer. Chain immutable lines, not callbacks into a
// stopped UI, and drop the tail once the last append has settled.
const pending = new Map<string, Promise<void>>();

function append(file: string, ready: Promise<unknown>, line: string): void {
	const previous = pending.get(file);
	const write = Promise.all([previous, ready])
		.then(() => fs.appendFile(file, line, { mode: 0o600 }))
		.catch(() => {
			// A failed diagnostic write must not prevent cleanup or later writes.
		})
		.finally(() => {
			if (pending.get(file) === write) pending.delete(file);
		});
	pending.set(file, write);
}

/** After stopping the UI, wait for queued profile writes before forcing process exit. */
export async function flushTuiProfiles(): Promise<void> {
	await Promise.all(pending.values());
}

function record(histogram: RecordableHistogram, ms: number): void {
	// Node's histograms accept positive integers only.
	histogram.record(Math.max(1, Math.round(ms * 1e6)));
}

function summarize(histogram: Histogram, baselineMs = 0) {
	const count = histogram.count;
	if (!count) return { count };
	const ms = (ns: number) => Math.max(0, Math.round((ns - baselineMs * 1e6) / 1000)) / 1000;
	const result = {
		count,
		p50: ms(histogram.percentile(50)),
		p95: ms(histogram.percentile(95)),
		max: ms(histogram.max),
	};
	histogram.reset();
	return result;
}

/** Opt-in one-second windows. Never retain input, component text or terminal buffers. */
export class TuiProfile {
	private readonly tui: TUI;
	private readonly file: string;
	private readonly timer: NodeJS.Timeout;
	private readonly probe: TerminalProbe;
	private readonly terminalRtt = createHistogram();
	private readonly loop = monitorEventLoopDelay({ resolution: LOOP_INTERVAL_MS });
	private readonly frames = createHistogram();
	private readonly writes = createHistogram();
	private readonly loaderLate = createHistogram();
	private readonly scrollToFrame = createHistogram();
	private readonly inputToFrame = createHistogram();
	private scrollAt: number | undefined;
	private inputAt: number | undefined;
	private windowStart = performance.now();
	private cpu = process.cpuUsage();
	private readonly ready: Promise<string | undefined>;

	constructor(tui: TUI, directory: string, probe: TerminalProbe) {
		this.probe = probe;
		this.tui = tui;
		this.file = resolve(directory, `tui-profile-${process.pid}.jsonl`);
		this.ready = fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 }).catch(() => undefined);
		this.loop.enable();
		this.timer = setInterval(() => {
			// If the disk is slow, extend the window rather than queuing more writes.
			if (!pending.has(this.file)) append(this.file, this.ready, this.sample());
		}, 1000).unref();
	}

	roundTrip(ms: number): void {
		record(this.terminalRtt, ms);
	}

	// Multiple events can share a frame. Keep the oldest so bursts don't hide latency.
	scroll(start?: number): void {
		this.scrollAt ??= start ?? performance.now();
	}

	input(): void {
		this.inputAt ??= performance.now();
	}

	loaderTick(previous: number | undefined, intervalMs: number): number {
		const now = performance.now();
		if (previous !== undefined) record(this.loaderLate, now - previous - intervalMs);
		return now;
	}

	wrote(start: number): void {
		record(this.writes, performance.now() - start);
	}

	rendered(start: number): void {
		const now = performance.now();
		record(this.frames, now - start);
		if (this.scrollAt !== undefined) record(this.scrollToFrame, now - this.scrollAt);
		if (this.inputAt !== undefined) record(this.inputToFrame, now - this.inputAt);
		this.scrollAt = undefined;
		this.inputAt = undefined;
	}

	private sample(): string {
		const now = performance.now();
		const cpu = process.cpuUsage();
		const sample = {
			at: new Date().toISOString(),
			mode: this.tui.mode,
			windowMs: Math.round(now - this.windowStart),
			cpuMs: Math.round((cpu.user - this.cpu.user + cpu.system - this.cpu.system) / 1000),
			totals: this.tui.getRenderMetrics(),
			loopLateMs: summarize(this.loop, LOOP_INTERVAL_MS),
			frameMs: summarize(this.frames),
			writeMs: summarize(this.writes),
			terminalRttMs: summarize(this.terminalRtt),
			terminalRttPendingMs: this.probe.pendingMs,
			loaderLateMs: summarize(this.loaderLate),
			scrollToFrameMs: summarize(this.scrollToFrame),
			inputToFrameMs: summarize(this.inputToFrame),
		};
		this.cpu = cpu;
		this.windowStart = now;
		return `${JSON.stringify(sample)}\n`;
	}

	stop(): void {
		clearInterval(this.timer);
		this.loop.disable();
		tuiProfiles.delete(this.tui.terminal);
		append(this.file, this.ready, this.sample());
	}
}
