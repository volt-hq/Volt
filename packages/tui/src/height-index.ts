/**
 * Prefix-sum (Fenwick) index over row heights. Updates, appends, offset lookups, and row-at-offset searches are
 * O(log n); replacing every height is O(n).
 */
export class HeightIndex {
	/** 1-based Fenwick tree; tree[0] is unused. */
	private tree: number[] = [0];
	private values: number[] = [];
	private sum = 0;

	get length(): number {
		return this.values.length;
	}

	/** Sum of every height. */
	get total(): number {
		return this.sum;
	}

	/** Replace all heights. */
	reset(heights: readonly number[]): void {
		const count = heights.length;
		this.values = heights.map(normalizeHeight);
		this.tree = new Array<number>(count + 1).fill(0);
		this.sum = 0;
		for (let index = 0; index < count; index++) {
			const position = index + 1;
			const value = this.values[index]!;
			this.sum += value;
			const node = this.tree[position]! + value;
			this.tree[position] = node;
			const parent = position + (position & -position);
			if (parent <= count) this.tree[parent] = this.tree[parent]! + node;
		}
	}

	push(height: number): void {
		const value = normalizeHeight(height);
		const position = this.values.length + 1;
		// A Fenwick node covers (position - lowbit, position]; everything before the new value is already indexed.
		const covered = this.prefix(position - 1) - this.prefix(position - (position & -position));
		this.values.push(value);
		this.tree.push(covered + value);
		this.sum += value;
	}

	get(index: number): number {
		return this.values[index] ?? 0;
	}

	set(index: number, height: number): void {
		if (index < 0 || index >= this.values.length) throw new RangeError(`Height index ${index} is out of range`);
		const value = normalizeHeight(height);
		const delta = value - this.values[index]!;
		if (delta === 0) return;
		this.values[index] = value;
		this.sum += delta;
		for (let position = index + 1; position < this.tree.length; position += position & -position) {
			this.tree[position]! += delta;
		}
	}

	/** Sum of the heights before `index`, i.e. the first line of row `index`. */
	prefix(index: number): number {
		let total = 0;
		for (let position = Math.min(index, this.values.length); position > 0; position -= position & -position) {
			total += this.tree[position]!;
		}
		return total;
	}

	/**
	 * Row containing line `offset`: the largest index whose prefix is at most `offset`, skipping zero-height rows.
	 * Offsets past the end map to the last row; an empty index returns -1.
	 */
	find(offset: number): number {
		const count = this.values.length;
		if (count === 0) return -1;
		if (offset >= this.sum) return count - 1;
		let position = 0;
		let remaining = Math.max(0, offset);
		let step = 1;
		while (step * 2 <= count) step *= 2;
		for (; step > 0; step >>= 1) {
			const next = position + step;
			if (next <= count && this.tree[next]! <= remaining) {
				position = next;
				remaining -= this.tree[next]!;
			}
		}
		return Math.min(position, count - 1);
	}
}

function normalizeHeight(height: number): number {
	return Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0;
}
