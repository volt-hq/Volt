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
	mode: string;
	oid: string;
	size: number;
	allowBinary: boolean;
	sha256?: string;
	range?: ReviewSnapshotLineRange;
}

export interface ProbeTree {
	oid: string;
	entries: Map<string, Pick<ProbeFile, "mode" | "oid">>;
}

/** ls-tree normalizes modes. Request each containing tree once to check the stored entries back to the root. */
export function probeObjects(
	files: ProbeFile[],
	root: string,
	directories: ReadonlyMap<string, ReviewSnapshotTreeEntry>,
) {
	const trees = new Map<string, ProbeTree>();
	for (const file of files) {
		let { path, mode, oid } = file;
		while (path) {
			const slash = path.lastIndexOf("/");
			const name = path.slice(slash + 1);
			path = slash < 0 ? "" : path.slice(0, slash);
			const parent = path ? directories.get(path)?.oid : root;
			requireInput(parent && parent.length === root.length);
			let tree = trees.get(parent);
			if (!tree) {
				tree = { oid: parent, entries: new Map() };
				trees.set(parent, tree);
			}
			const previous = tree.entries.get(name);
			requireInput(!previous || (previous.mode === mode && previous.oid === oid));
			tree.entries.set(name, { mode, oid });
			// Directory modes in the object are not zero-padded like ls-tree output.
			mode = "40000";
			oid = parent;
		}
	}
	return [...trees.values(), ...files];
}

const MAX_FILES = 1024;
const MIB = 1024 * 1024;

/** Guest-relative components under the export rules. Throws on any violation; shared with the wire codec. */
export function probePathComponents(path: string): string[] {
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

/** Add paths one at a time and check all prefixes on a case-insensitive guest. `add` returns false on a
 * duplicate, case-fold alias or file/directory alias; it throws on a path that fails {@link probePathComponents}. */
export function createProbeLayout(): (path: string) => boolean {
	const names = new Map<string, string>();
	return (path) => {
		let prefix = "";
		for (const part of probePathComponents(path)) {
			prefix = prefix ? `${prefix}/${part}` : part;
			const key = prefix.toLowerCase();
			const previous = names.get(key);
			const directory = prefix !== path;
			if (previous !== undefined && !(directory && previous === `${prefix}/`)) return false;
			names.set(key, directory ? `${prefix}/` : prefix);
		}
		return true;
	};
}

/** Only the approved names are ASCII. Also fold sharp s, long s and Latin ligatures to their ASCII aliases. */
function inventoryKey(path: string) {
	return path.toLowerCase().replace(/[\u00DF\u017F\uFB00-\uFB06]/gu, (letter) => letter.toUpperCase().toLowerCase());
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
		const roots = new Map<string, string>();
		const directories = new Set<string>();
		for (const root of approval.roots) {
			let key = "";
			for (const part of probePathComponents(root)) {
				key = key ? `${key}/${part.toLowerCase()}` : part.toLowerCase();
				directories.add(key);
			}
			requireInput(!roots.has(key));
			roots.set(key, root);
		}
		for (const { path, role } of approval.files) {
			requireInput(role === "resource" || (role === "source" && path.endsWith(extension)));
			inputs.push({ path, role });
		}
		const controls = [
			{ path: "Package.swift", role: "control", pin: approval.manifest },
			{ path: "Package.resolved", role: "control", pin: approval.lock },
		] as const;
		const controlNames = new Map(controls.map(({ path }) => [path.toLowerCase(), path]));
		const product = new Set([path, ...inputs.map((file) => file.path)]);
		const used = new Set<string>();
		for (const tree of [trees.base, trees.head]) {
			for (const candidate of tree.keys()) {
				const key = inventoryKey(candidate);
				// The approval pins only Package.swift, not a toolchain-specific SwiftPM override.
				requireInput(!/^package@swift-\d+(?:\.\d+){0,2}\.swift$/.test(key));
				const control = controlNames.get(key.split("/", 1)[0]);
				requireInput(control === undefined || candidate === control);
				// A file cannot alias any directory leading to a root. Match roots folded, but require exact spelling.
				requireInput(!directories.has(key));
				let included = false;
				for (let slash = key.indexOf("/"); slash >= 0 && slash <= 1024; slash = key.indexOf("/", slash + 1)) {
					const root = roots.get(key.slice(0, slash));
					if (root !== undefined) {
						requireInput(candidate.startsWith(`${root}/`));
						used.add(root);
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
			requireInput(!controlNames.has(inventoryKey(change.path)));
		}
		inputs.push(...controls);
	}
	// Check every prefix, including generated files.
	const addPath = createProbeLayout();
	for (const layoutPath of [path, ...inputs.map((file) => file.path), ...approval.generatedPaths])
		requireInput(addPath(layoutPath));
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
			// A paged diff proves inspection only if both changed blobs are lossless review text.
			const allowBinary =
				role === "control" || (role === "resource" && trees.base.get(path)?.oid === trees.head.get(path)?.oid);
			return { path, role, mode: entry.mode, oid, size, allowBinary, sha256: pin?.sha256, range };
		});
	}
	const base = side("base");
	const head = side("head");
	binding.recheck();
	return { binding, scope, base, head };
}
