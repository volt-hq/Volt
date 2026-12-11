import { appendFile, appendFileSync } from "node:fs";
import { join } from "node:path";
import {
	createHistogram,
	type Histogram,
	monitorEventLoopDelay,
	performance,
	type RecordableHistogram,
} from "node:perf_hooks";
import type { Terminal } from "./terminal.ts";
import type { TUI } from "./tui.ts";

// A loader may hold a proxy that follows the active renderer across mode changes.
export const tuiProfiles = new WeakMap<Terminal, TuiProfile>();
const LOOP_INTERVAL_MS = 10;
const PROBE_INTERVAL_MS = 250;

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
	private readonly probeTimer: NodeJS.Timeout;
	private readonly terminalRtt = createHistogram();
	private probeAt: number | undefined;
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
	private writing = false;

	constructor(tui: TUI, directory: string) {
		this.tui = tui;
		this.file = join(directory, `tui-profile-${process.pid}.jsonl`);
		this.loop.enable();
		this.probeTimer = setInterval(() => {
			// Device Status Reports have no request ID. Never replace an outstanding
			// probe: a delayed reply would be attributed to the wrong request.
			if (this.probeAt !== undefined) return;
			this.probeAt = performance.now();
			this.tui.terminal.write("\x1b[5n");
		}, PROBE_INTERVAL_MS).unref();
		this.timer = setInterval(() => {
			// If the disk is slow, extend the window rather than queuing more writes.
			if (this.writing) return;
			this.writing = true;
			appendFile(this.file, this.sample(), { mode: 0o600 }, () => {
				this.writing = false;
			});
		}, 1000).unref();
	}

	get pendingRttMs(): number | undefined {
		return this.probeAt === undefined ? undefined : Math.round(performance.now() - this.probeAt);
	}

	stopProbing(): void {
		clearInterval(this.probeTimer);
	}

	consumeStatus(data: string): boolean {
		// Both ready and malfunction are replies. Don't consume other CSI sequences or pasted text.
		if (data !== "\x1b[0n" && data !== "\x1b[3n") return false;
		if (this.probeAt !== undefined) {
			record(this.terminalRtt, performance.now() - this.probeAt);
			this.probeAt = undefined;
		}
		return true;
	}

	// Multiple events can share a frame. Keep the oldest so bursts don't hide latency.
	scroll(): void {
		this.scrollAt ??= performance.now();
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
			terminalRttPendingMs: this.pendingRttMs,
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
		this.stopProbing();
		this.loop.disable();
		tuiProfiles.delete(this.tui.terminal);
		try {
			// Interactive shutdown can call process.exit immediately after stop().
			appendFileSync(this.file, this.sample(), { mode: 0o600 });
		} catch {
			// Diagnostics must not prevent terminal cleanup.
		}
	}
}
