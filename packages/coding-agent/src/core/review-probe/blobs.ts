import { Buffer, isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { ProbeFile } from "./layout.ts";
import { requireInput } from "./verification.ts";

function verify(file: ProbeFile, content: Buffer, slice: boolean) {
	const oid = createHash(file.oid.length === 40 ? "sha1" : "sha256")
		.update(`blob ${file.size}\0`)
		.update(content)
		.digest("hex");
	requireInput(oid === file.oid);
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
	return { path: file.path, role: file.role, oid, sha256, content };
}

/** Git's default --batch format. Only snapshot sizes control allocations, never bytes reported by the child. */
export function probeBatch(files: ProbeFile[], slice: boolean) {
	const bundle = createHash("sha256");
	const length = Buffer.alloc(4);
	const verified: ReturnType<typeof verify>[] = [];
	let header: Buffer | undefined;
	let content: Buffer | undefined;
	let offset = 0;
	return {
		input: files.map(({ oid }) => `${oid}\n`).join(""),
		push(chunk: Buffer) {
			while (chunk.length) {
				const file = files[verified.length];
				requireInput(file);
				header ??= Buffer.from(`${file.oid} blob ${file.size}\n`);
				if (offset < header.length) {
					const bytes = Math.min(chunk.length, header.length - offset);
					requireInput(header.subarray(offset, offset + bytes).equals(chunk.subarray(0, bytes)));
					offset += bytes;
					chunk = chunk.subarray(bytes);
					continue;
				}
				content ??= Buffer.alloc(file.size);
				if (offset < header.length + file.size) {
					const bytes = chunk.copy(content, offset - header.length);
					offset += bytes;
					chunk = chunk.subarray(bytes);
					continue;
				}
				requireInput(chunk[0] === 10);
				verified.push(verify(file, content, slice));
				for (const field of [Buffer.from(file.path), content]) {
					length.writeUInt32BE(field.length);
					bundle.update(length).update(field);
				}
				chunk = chunk.subarray(1);
				header = undefined;
				content = undefined;
				offset = 0;
			}
			return true;
		},
		finish() {
			requireInput(verified.length === files.length);
			return { files: verified, digest: bundle.digest("hex") };
		},
	};
}
