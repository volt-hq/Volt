import { reviewPathToUtf8 } from "../review-path.ts";
import type {
	ReviewSnapshot,
	ReviewSnapshotLineRange,
	ReviewSnapshotSide,
	ReviewSnapshotTreeEntry,
} from "../review-snapshot.ts";
import type { ProbeSelector } from "./plan.ts";
import { copyRange, type ProbeVerification, regularBlob, requireInput } from "./verification.ts";

interface Pin {
	readonly oid: string;
	readonly sha256: string;
}

const extensions = { swift: ".swift", python: ".py", c: ".c" } as const;

/** Supplied by the host catalog only. Paths are canonical review references, never pathspecs or globs. */
export type ProbeApproval = Pick<ProbeSelector, "path" | "subject" | "recipe" | "fixture"> & {
	readonly language: keyof typeof extensions;
	readonly generatedPaths: readonly string[];
} & (
		| {
				readonly scope: "linux-slice";
				readonly support: readonly (Pin & { path: string; range: ReviewSnapshotLineRange })[];
		  }
		| {
				readonly scope: "darwin-product";
				readonly roots: readonly string[];
				/** The exact product inventory in addition to the subject. */
				readonly files: readonly { path: string; role: "source" | "resource" }[];
				readonly manifest: Pin;
				readonly lock: Pin;
		  }
	);

interface Input {
	path: string;
	role: "subject" | "source" | "resource" | "control" | "support";
	pin?: Pin;
	range?: ReviewSnapshotLineRange;
}

export interface ProbeFile {
	path: string;
	role: Input["role"];
	oid: string;
	size: number;
	sha256?: string;
	range?: ReviewSnapshotLineRange;
}

const MAX_FILES = 1024;
const MIB = 1024 * 1024;

function components(path: string): string[] {
	// The allowed ASCII alphabet needs no review escapes; don't normalize ./ or trailing separators.
	requireInput(path.length <= 1024 && reviewPathToUtf8(path) === path);
	const names = path.split("/");
	requireInput(names.length <= 24);
	for (const name of names) {
		requireInput(/^[A-Za-z0-9+_. -]{1,128}$/.test(name) && !/^-|[. ]$/.test(name));
		requireInput(!/^(?:\.git|\.build|\.swiftpm|\.volt|\.volt-probe)$/i.test(name));
		requireInput(!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
	}
	return names;
}

/** Check all prefixes, including generated files, on a case-insensitive guest. */
function checkLayout(paths: string[]) {
	const names = new Map<string, string>();
	for (const path of paths) {
		let prefix = "";
		for (const part of components(path)) {
			prefix = prefix ? `${prefix}/${part}` : part;
			const key = prefix.toLowerCase();
			const previous = names.get(key);
			const directory = prefix !== path;
			requireInput(previous === undefined || (directory && previous === `${prefix}/`));
			names.set(key, directory ? `${prefix}/` : prefix);
		}
	}
}

/** Resolve both inventories before allocating any blob buffers. Copy every pin needed after the first await. */
export function prepareProbeInputs(
	snapshot: ReviewSnapshot,
	verification: ProbeVerification,
	selector: ProbeSelector,
	approval: ProbeApproval,
	trees: Record<ReviewSnapshotSide, ReadonlyMap<string, ReviewSnapshotTreeEntry>>,
	maxBlobBytes: number,
) {
	const binding = verification.bind(snapshot, selector, approval);
	const { path } = binding.pins.selector;
	const extension = extensions[approval.language];
	requireInput(Object.hasOwn(extensions, approval.language) && path.endsWith(extension));
	requireInput(approval.generatedPaths.length <= MAX_FILES);
	const inputs: Input[] = [];
	const { scope } = approval;
	if (scope === "linux-slice") {
		requireInput(approval.support.length <= 8);
		for (const support of approval.support) {
			requireInput(support.path.endsWith(extension));
			inputs.push({ path: support.path, role: "support", pin: support, range: copyRange(support.range) });
		}
	} else {
		requireInput(
			scope === "darwin-product" && approval.language === "swift" && approval.files.length + 3 <= MAX_FILES,
		);
		requireInput(approval.roots.length > 0 && approval.roots.length <= approval.files.length + 1);
		const roots = new Set<string>();
		for (const root of approval.roots) {
			components(root);
			requireInput(!roots.has(root));
			roots.add(root);
		}
		for (const { path, role } of approval.files) {
			requireInput(role === "resource" || (role === "source" && path.endsWith(extension)));
			inputs.push({ path, role });
		}
		const product = new Set([path, ...inputs.map((file) => file.path)]);
		const used = new Set<string>();
		for (const tree of [trees.base, trees.head]) {
			for (const candidate of tree.keys()) {
				let included = false;
				for (
					let slash = candidate.indexOf("/");
					slash >= 0 && slash <= 1024;
					slash = candidate.indexOf("/", slash + 1)
				) {
					const prefix = candidate.slice(0, slash);
					if (roots.has(prefix)) {
						used.add(prefix);
						included = true;
						break;
					}
				}
				requireInput(included === product.has(candidate));
			}
		}
		requireInput(used.size === roots.size);
		for (const change of snapshot.changedFiles) {
			if (product.has(change.path)) binding.requireProductChange(change);
			requireInput(change.path !== "Package.swift" && change.path !== "Package.resolved");
		}
		inputs.push(
			{ path: "Package.swift", role: "control", pin: approval.manifest },
			{ path: "Package.resolved", role: "control", pin: approval.lock },
		);
	}
	checkLayout([path, ...inputs.map((file) => file.path), ...approval.generatedPaths]);
	// Byte order and JS code unit order coincide on the accepted ASCII paths.
	inputs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	inputs.unshift({ path, role: "subject" });
	function side(revision: ReviewSnapshotSide): ProbeFile[] {
		let total = 0;
		return inputs.map(({ path, role, pin, range }) => {
			const entry = trees[revision].get(path);
			requireInput(regularBlob(entry) && entry.path === path);
			const { size, oid } = entry;
			requireInput(
				size !== undefined && Number.isSafeInteger(size) && size >= 0 && size <= Math.min(maxBlobBytes, 8 * MIB),
			);
			total += size;
			requireInput(total <= 32 * MIB);
			requireInput(
				oid.length === binding.pins.snapshot.baseTree.length && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid),
			);
			if (role === "subject") {
				requireInput(oid === (revision === "base" ? binding.pins.baseBlob : binding.pins.headBlob));
				range = binding.pins.selector[revision];
			}
			if (role === "support" || role === "control")
				requireInput(pin && pin.oid === oid && /^[a-f0-9]{64}$/.test(pin.sha256));
			if (scope === "linux-slice" && range) requireInput(range.endLine - range.startLine < 256);
			return { path, role, oid, size, sha256: pin?.sha256, range };
		});
	}
	const base = side("base");
	const head = side("head");
	binding.recheck();
	return { binding, scope, base, head };
}
