import { Buffer, isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { ProbeFile, ProbeTree } from "./layout.ts";
import { requireInput } from "./verification.ts";

function verifyTree(tree: ProbeTree, content: Buffer) {
	// Raw entries are <mode> SP <name> NUL <binary oid>. Approved names are ASCII; don't fold other bytes.
	const matched = new Set<string>();
	for (let offset = 0; offset < content.length; ) {
		const space = content.indexOf(32, offset);
		const nul = content.indexOf(0, offset);
		const end = nul + 1 + tree.oid.length / 2;
		requireInput(space > offset && nul > space + 1 && end <= content.length);
		const name = content.toString("latin1", space + 1, nul);
		const entry = tree.entries.get(name);
		if (entry) {
			requireInput(!matched.has(name) && content.toString("latin1", offset, space) === entry.mode);
			requireInput(content.toString("hex", nul + 1, end) === entry.oid);
			matched.add(name);
		}
		offset = end;
	}
	requireInput(matched.size === tree.entries.size);
}

function verifyBlob(file: ProbeFile, content: Buffer, slice: boolean) {
	const sha256 = createHash("sha256").update(content).digest("hex");
	requireInput(file.sha256 === undefined || file.sha256 === sha256);
	// Inspect Git LFS's full 1 KiB pointer window without trimming the exported bytes.
	const prefix = content.subarray(0, 1024).toString("utf8");
	requireInput(
		!/^[\p{White_Space}\uFEFF]*version https:\/\/(?:git-lfs\.github\.com\/spec\/|hawser\.github\.com\/spec\/|git-media\.io\/v\/)/u.test(
			prefix,
		),
	);
	if (!file.allowBinary) requireInput(isUtf8(content) && !content.includes(0));
	if (file.range) {
		// Count Git lines directly, including any CR and final LF in the byte budget. Never re-encode text.
		let offset = 0;
		let start = 0;
		for (let line = 1; line <= file.range.endLine; line++) {
			requireInput(offset < content.length);
			if (line === file.range.startLine) start = offset;
			const lf = content.indexOf(10, offset);
			offset = lf === -1 ? content.length : lf + 1;
		}
		requireInput(!slice || offset - start <= 64 * 1024);
	}
	return { path: file.path, role: file.role, oid: file.oid, sha256, content };
}

/** Git's default --batch format. Tree metadata is bounded separately from the preflighted blob sizes. */
export function probeBatch(objects: (ProbeTree | ProbeFile)[], slice: boolean, maxMetadataBytes: number) {
	const bundle = createHash("sha256");
	const length = Buffer.alloc(4);
	const verified: ReturnType<typeof verifyBlob>[] = [];
	let index = 0;
	let header = "";
	let content: Buffer | undefined;
	let offset = 0;
	return {
		input: objects.map(({ oid }) => `${oid}\n`).join(""),
		push(chunk: Buffer) {
			while (chunk.length) {
				const object = objects[index];
				requireInput(object);
				const tree = "entries" in object;
				const type = tree ? "tree" : "blob";
				if (!content) {
					const lf = chunk.indexOf(10);
					const end = lf < 0 ? chunk.length : lf;
					requireInput(header.length + end <= 96);
					header += chunk.toString("latin1", 0, end);
					if (lf < 0) break;
					const size = tree ? Number(header.slice(header.lastIndexOf(" ") + 1)) : object.size;
					requireInput(header === `${object.oid} ${type} ${size}`);
					if (tree) {
						requireInput(Number.isSafeInteger(size) && size > 0 && size <= maxMetadataBytes);
						maxMetadataBytes -= size;
					}
					content = Buffer.alloc(size);
					chunk = chunk.subarray(lf + 1);
				}
				const bytes = chunk.copy(content, offset);
				offset += bytes;
				chunk = chunk.subarray(bytes);
				if (!chunk.length) break;
				requireInput(chunk[0] === 10);
				const oid = createHash(object.oid.length === 40 ? "sha1" : "sha256")
					.update(`${type} ${content.length}\0`)
					.update(content)
					.digest("hex");
				requireInput(oid === object.oid);
				if (tree) {
					verifyTree(object, content);
				} else {
					verified.push(verifyBlob(object, content, slice));
					for (const field of [Buffer.from(object.path), content]) {
						length.writeUInt32BE(field.length);
						bundle.update(length).update(field);
					}
				}
				chunk = chunk.subarray(1);
				index++;
				header = "";
				content = undefined;
				offset = 0;
			}
			return true;
		},
		finish() {
			requireInput(index === objects.length);
			return { files: verified, digest: bundle.digest("hex") };
		},
	};
}
