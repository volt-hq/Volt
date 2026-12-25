/** Lifetime token and provider-cost totals for one session or isolated workflow. */
export interface SessionUsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}
