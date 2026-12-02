import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import {
	brandWindowsExecutable,
	readWindowsVersionStrings,
	windowsVersionStrings,
} from "./windows-executable-branding.mjs";

const RT_ICON = 3;
const NODE_STRINGS = {
	CompanyName: "Node.js",
	FileDescription: "Node.js JavaScript Runtime",
	FileVersion: "24.20.0",
	InternalName: "node",
	LegalCopyright: "Copyright Node.js contributors. MIT license.",
	OriginalFilename: "node.exe",
	ProductName: "Node.js",
	ProductVersion: "24.20.0",
};

const directory = mkdtempSync(join(tmpdir(), "volt-windows-branding-"));
after(() => rmSync(directory, { recursive: true, force: true }));
let fileCount = 0;

// The signature and IHDR chunk of a PNG image, followed by a marker; branding reads only the header.
function png(width, height, marker = "volt") {
	const header = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
	header.writeUInt32BE(13, 8);
	header.write("IHDR", 12, "latin1");
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	header.writeUInt8(8, 24);
	header.writeUInt8(6, 25);
	return Buffer.concat([header, Buffer.from(marker, "latin1")]);
}

// An executable with node.exe's version information and a two-image icon group, or no resources.
function buildExecutable({ resources = true } = {}) {
	const executable = NtExecutable.createEmpty();
	if (resources) {
		const resourceTable = NtExecutableResource.from(executable);
		Resource.VersionInfo.create(1033, { fileVersionMS: (24 << 16) | 20, fileType: 1 }, [
			{ lang: 1033, codepage: 1200, values: NODE_STRINGS },
		]).outputToResourceEntries(resourceTable.entries);
		Resource.IconGroupEntry.replaceIconsForResource(resourceTable.entries, 1, 1033, [
			new Data.RawIconItem(png(16, 16, "node-16"), 16, 16, 32),
			new Data.RawIconItem(png(32, 32, "node-32"), 32, 32, 32),
		]);
		resourceTable.outputResource(executable);
	}
	return Buffer.from(executable.generate());
}

function writeExecutable(bytes) {
	fileCount += 1;
	const path = join(directory, `volt-${fileCount}.exe`);
	writeFileSync(path, bytes);
	return path;
}

function readResources(path) {
	return NtExecutableResource.from(NtExecutable.from(readFileSync(path))).entries;
}

const copyright = "Copyright (c) 2026 Volt. MIT License";

test("replaces node.exe's version information and icons with Volt's", () => {
	const path = writeExecutable(buildExecutable());
	assert.deepEqual(readWindowsVersionStrings(readFileSync(path)), NODE_STRINGS);
	const iconPng = png(128, 128);

	const written = brandWindowsExecutable(path, { version: "1.2.3", copyright, iconPng });

	assert.deepEqual(written, windowsVersionStrings({ version: "1.2.3", copyright }));
	assert.equal(written.FileDescription, "Volt");
	assert.equal(written.OriginalFilename, "volt.exe");
	assert.deepEqual(readWindowsVersionStrings(readFileSync(path)), written);

	const entries = readResources(path);
	const versionInfos = Resource.VersionInfo.fromEntries(entries);
	assert.equal(versionInfos.length, 1);
	const fixedInfo = versionInfos[0].fixedInfo;
	assert.equal(fixedInfo.fileVersionMS, 0x0001_0002);
	assert.equal(fixedInfo.fileVersionLS, 0x0003_0000);
	assert.equal(fixedInfo.productVersionMS, 0x0001_0002);
	assert.equal(fixedInfo.productVersionLS, 0x0003_0000);
	assert.equal(fixedInfo.fileType, 1);

	const groups = Resource.IconGroupEntry.fromEntries(entries);
	assert.equal(groups.length, 1);
	assert.equal(groups[0].id, 1);
	assert.equal(groups[0].lang, 1033);
	assert.equal(groups[0].icons.length, 1);
	assert.equal(groups[0].icons[0].width, 128);
	assert.equal(groups[0].icons[0].height, 128);
	assert.equal(groups[0].icons[0].bitCount, 32);
	const icons = entries.filter((entry) => entry.type === RT_ICON);
	assert.equal(icons.length, 1, "the replaced node.exe icon images must be removed");
	assert.deepEqual(Buffer.from(icons[0].bin), iconPng);
});

test("adds version information and an icon to an executable without resources", () => {
	const path = writeExecutable(buildExecutable({ resources: false }));
	assert.equal(readWindowsVersionStrings(readFileSync(path)), undefined);

	const written = brandWindowsExecutable(path, { version: "1.2.3", copyright, iconPng: png(256, 256) });

	assert.deepEqual(readWindowsVersionStrings(readFileSync(path)), written);
	const groups = Resource.IconGroupEntry.fromEntries(readResources(path));
	assert.equal(groups.length, 1);
	// An icon directory entry records 256 pixels as 0.
	assert.equal(groups[0].icons[0].width, 0);
	assert.equal(groups[0].icons[0].height, 0);
});

test("keeps a prerelease version string while the numeric version drops the suffix", () => {
	const path = writeExecutable(buildExecutable());

	brandWindowsExecutable(path, { version: "0.10.0-beta.1", copyright, iconPng: png(128, 128) });

	const strings = readWindowsVersionStrings(readFileSync(path));
	assert.equal(strings.FileVersion, "0.10.0-beta.1");
	assert.equal(strings.ProductVersion, "0.10.0-beta.1");
	const fixedInfo = Resource.VersionInfo.fromEntries(readResources(path))[0].fixedInfo;
	assert.equal(fixedInfo.fileVersionMS, 0x0000_000a);
	assert.equal(fixedInfo.fileVersionLS, 0);
});

test("rejects invalid versions and icons without modifying the executable", () => {
	const original = buildExecutable();
	const path = writeExecutable(original);
	const cases = [
		[{ version: "1.2", iconPng: png(128, 128) }, /Cannot derive a Windows file version from "1\.2"/],
		[{ version: "70000.0.0", iconPng: png(128, 128) }, /must not exceed 65535/],
		[{ version: "1.2.3", iconPng: Buffer.from("<svg/>") }, /must be a PNG image/],
		[{ version: "1.2.3", iconPng: png(512, 512) }, /at most 256x256, got 512x512/],
	];
	for (const [options, message] of cases) {
		assert.throws(() => brandWindowsExecutable(path, { copyright, ...options }), message);
		assert.deepEqual(readFileSync(path), original);
	}
});
