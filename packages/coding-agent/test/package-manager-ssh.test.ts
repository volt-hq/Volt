import { describe, expect, it } from "vitest";
import { DefaultPackageManager, parsePackageSource } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

describe("Package Manager git source parsing", () => {
	describe("protocol URLs without git: prefix", () => {
		it("should parse https:// URL", () => {
			expect(parsePackageSource("https://github.com/user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
			});
		});

		it("should parse ssh:// URL", () => {
			expect(parsePackageSource("ssh://git@github.com/user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
				repo: "ssh://git@github.com/user/repo",
			});
		});
	});

	describe("shorthand URLs with git: prefix", () => {
		it("should parse git@host:path format", () => {
			expect(parsePackageSource("git:git@github.com:user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
				repo: "git@github.com:user/repo",
				pinned: false,
			});
		});

		it("should parse host/path shorthand", () => {
			expect(parsePackageSource("git:github.com/user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
			});
		});

		it("should parse shorthand with ref", () => {
			expect(parsePackageSource("git:git@github.com:user/repo@v1.0.0")).toMatchObject({
				type: "git",
				ref: "v1.0.0",
				pinned: true,
			});
		});
	});

	describe("unsupported without git: prefix", () => {
		it("should treat git@host:path as local without git: prefix", () => {
			expect(parsePackageSource("git@github.com:user/repo")).toEqual({
				type: "local",
				path: "git@github.com:user/repo",
			});
		});

		it("should treat host/path shorthand as local without git: prefix", () => {
			expect(parsePackageSource("github.com/user/repo")).toEqual({
				type: "local",
				path: "github.com/user/repo",
			});
		});
	});

	describe("identity normalization", () => {
		it("should normalize protocol and shorthand-prefixed URLs to same identity", () => {
			const packageManager = new DefaultPackageManager({
				cwd: process.cwd(),
				agentDir: process.cwd(),
				settingsManager: SettingsManager.inMemory(),
			});
			const prefixed = packageManager.getPackageIdentity("git:git@github.com:user/repo");
			const https = packageManager.getPackageIdentity("https://github.com/user/repo");
			const ssh = packageManager.getPackageIdentity("ssh://git@github.com/user/repo");

			expect(prefixed).toBe("git:github.com/user/repo");
			expect(prefixed).toBe(https);
			expect(prefixed).toBe(ssh);
		});
	});
});
