// Replaces the version information and icon that the standalone volt.exe inherits from node.exe,
// so Windows (Task Manager, Explorer, Process Explorer) shows Volt instead of "Node.js JavaScript
// Runtime" with the Node.js icon. Runs on the copied runtime before the SEA blob is injected; the
// executable is unsigned, so rewriting its resources invalidates no signature.

import { readFileSync, writeFileSync } from "node:fs";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";

const RT_VERSION = 16;
// en-US, UTF-16: the language node.exe's version information uses.
const LANGUAGE = { lang: 1033, codepage: 1200 };
const VS_FFI_FILEFLAGSMASK = 0x3f;
const VOS_NT_WINDOWS32 = 0x40004;
const VFT_APP = 1;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// An icon directory entry stores each dimension in one byte, with 0 meaning 256.
const MAX_ICON_DIMENSION = 256;

function parseVersion(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]*)?$/.exec(version);
	if (!match) throw new Error(`Cannot derive a Windows file version from "${version}"`);
	const parts = match.slice(1, 4).map(Number);
	if (parts.some((part) => part > 0xffff)) {
		throw new Error(`Windows file version components must not exceed 65535: "${version}"`);
	}
	return parts;
}

function readPngSize(png) {
	if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") {
		throw new Error("The Windows executable icon must be a PNG image");
	}
	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	if (width < 1 || height < 1 || width > MAX_ICON_DIMENSION || height > MAX_ICON_DIMENSION) {
		throw new Error(`The Windows executable icon must be at most ${MAX_ICON_DIMENSION}x${MAX_ICON_DIMENSION}, got ${width}x${height}`);
	}
	return { width, height };
}

/** The version information strings a branded volt.exe carries. */
export function windowsVersionStrings({ version, copyright }) {
	return {
		CompanyName: "volt-hq",
		FileDescription: "Volt",
		FileVersion: version,
		InternalName: "volt",
		LegalCopyright: copyright,
		OriginalFilename: "volt.exe",
		ProductName: "Volt",
		ProductVersion: version,
	};
}

/** Returns the en-US version information strings of a PE image, or undefined when it has none. */
export function readWindowsVersionStrings(bytes) {
	const resources = NtExecutableResource.from(NtExecutable.from(bytes));
	const versionInfo = Resource.VersionInfo.fromEntries(resources.entries)[0];
	if (!versionInfo) return undefined;
	const hasLanguage = versionInfo
		.getAllLanguagesForStringValues()
		.some(({ lang, codepage }) => lang === LANGUAGE.lang && codepage === LANGUAGE.codepage);
	return hasLanguage ? versionInfo.getStringValues(LANGUAGE) : undefined;
}

/**
 * Rewrites the PE file at `path` in place: its version information becomes Volt's, and every icon
 * group it has (or a new group 1) holds only `iconPng`. Validates every input before writing.
 * Returns the version strings written.
 */
export function brandWindowsExecutable(path, { version, copyright, iconPng }) {
	const [major, minor, patch] = parseVersion(version);
	const { width, height } = readPngSize(iconPng);
	const strings = windowsVersionStrings({ version, copyright });
	const executable = NtExecutable.from(readFileSync(path));
	const resources = NtExecutableResource.from(executable);

	resources.entries = resources.entries.filter((entry) => entry.type !== RT_VERSION);
	const versionInfo = Resource.VersionInfo.create(
		LANGUAGE.lang,
		{
			fileVersionMS: (major << 16) | minor,
			fileVersionLS: patch << 16,
			productVersionMS: (major << 16) | minor,
			productVersionLS: patch << 16,
			fileFlagsMask: VS_FFI_FILEFLAGSMASK,
			fileFlags: 0,
			fileOS: VOS_NT_WINDOWS32,
			fileType: VFT_APP,
			fileSubtype: 0,
		},
		[{ ...LANGUAGE, values: strings }],
	);
	versionInfo.outputToResourceEntries(resources.entries);

	// Replacing a group also drops the icon images no remaining group uses.
	const icon = new Data.RawIconItem(iconPng, width, height, 32);
	const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
	for (const group of groups.length > 0 ? groups : [{ id: 1, lang: LANGUAGE.lang }]) {
		Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, [icon]);
	}

	// Shrink the section's raw size with its virtual size: the new resources are smaller than node.exe's,
	// and a raw size larger than the shifted virtual range makes the image malformed (LIEF, which
	// postject uses, reports corrupted relocations).
	resources.outputResource(executable, false, true);
	writeFileSync(path, Buffer.from(executable.generate()));
	return strings;
}
