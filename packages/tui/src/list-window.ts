/**
 * Sticky-window viewport state for vertical selectable lists.
 *
 * Keeps `scrollTop` stable when pointer hover moves selection inside the visible
 * slice, snaps `scrollTop` when keyboard navigation moves outside it, and scrolls
 * on mouse wheel while keeping selection synced to the viewport or pointer row.
 */
export class ListWindow {
	scrollTop = 0;

	reset(): void {
		this.scrollTop = 0;
	}

	/** Clamp `scrollTop` to keep `selectedRow` inside `[start, end)` without moving when already visible. */
	fit(totalRows: number, maxVisible: number, selectedRow: number): { start: number; end: number } {
		const visible = Math.max(1, maxVisible);
		const maxStart = Math.max(0, totalRows - visible);
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxStart));
		if (selectedRow >= 0 && selectedRow < totalRows) {
			if (selectedRow < this.scrollTop) this.scrollTop = selectedRow;
			else if (selectedRow >= this.scrollTop + visible) {
				this.scrollTop = selectedRow - visible + 1;
			}
		}
		return {
			start: this.scrollTop,
			end: Math.min(this.scrollTop + visible, totalRows),
		};
	}

	/** Scroll a uniform 1-row-per-item list by `direction` and shift `selectedIndex` by the scroll delta. */
	wheel(
		totalItems: number,
		maxVisible: number,
		selectedIndex: number,
		direction: -1 | 1,
	): { handled: boolean; changed: boolean; selectedIndex: number } {
		const visible = Math.max(1, maxVisible);
		if (totalItems <= visible) {
			return { handled: false, changed: false, selectedIndex };
		}
		const maxStart = totalItems - visible;
		const prev = Math.max(0, Math.min(this.scrollTop, maxStart));
		const next = Math.max(0, Math.min(prev + direction, maxStart));
		const delta = next - prev;
		if (delta === 0) {
			return { handled: true, changed: false, selectedIndex };
		}
		this.scrollTop = next;
		const nextSelected = Math.max(next, Math.min(next + visible - 1, selectedIndex + delta));
		return { handled: true, changed: true, selectedIndex: nextSelected };
	}

	/**
	 * Scroll a heterogeneous visual-row list (e.g. items interleaved with section headers/separators)
	 * by `direction` while syncing selection to the hovered item row or nearest visible item.
	 */
	wheelRows<T>(
		rows: readonly T[],
		maxVisible: number,
		selectedItemIndex: number,
		direction: -1 | 1,
		hoveredLocalRow: number,
		itemIndexOf: (row: T) => number | undefined,
	): { handled: boolean; changed: boolean; selectedIndex: number } {
		const visible = Math.max(1, maxVisible);
		if (rows.length <= visible) {
			return { handled: false, changed: false, selectedIndex: selectedItemIndex };
		}
		const maxStart = rows.length - visible;
		const prev = Math.max(0, Math.min(this.scrollTop, maxStart));
		const next = Math.max(0, Math.min(prev + direction, maxStart));
		if (next === prev) {
			return { handled: true, changed: false, selectedIndex: selectedItemIndex };
		}
		this.scrollTop = next;
		const windowEnd = next + visible - 1;
		const hoveredRow = hoveredLocalRow >= 0 && hoveredLocalRow < visible ? rows[next + hoveredLocalRow] : undefined;
		const hoveredItem = hoveredRow === undefined ? undefined : itemIndexOf(hoveredRow);
		if (hoveredItem !== undefined) {
			return { handled: true, changed: true, selectedIndex: hoveredItem };
		}
		const selectedRow = rows.findIndex((row) => itemIndexOf(row) === selectedItemIndex);
		let nextSelected = selectedItemIndex;
		if (selectedRow < next) {
			for (let r = next; r <= windowEnd; r++) {
				const idx = itemIndexOf(rows[r]!);
				if (idx !== undefined) {
					nextSelected = idx;
					break;
				}
			}
		} else if (selectedRow > windowEnd) {
			for (let r = windowEnd; r >= next; r--) {
				const idx = itemIndexOf(rows[r]!);
				if (idx !== undefined) {
					nextSelected = idx;
					break;
				}
			}
		}
		return { handled: true, changed: true, selectedIndex: nextSelected };
	}
}
