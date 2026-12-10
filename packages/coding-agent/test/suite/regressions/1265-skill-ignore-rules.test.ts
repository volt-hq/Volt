import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadSkillsFromDir } from "../../../src/core/skills.ts";

describe("issue #1265 skill loading ignore-file rules", () => {
	const roots: string[] = [];

	afterEach(() => {
		while (roots.length > 0) {
			const root = roots.pop();
			if (root) rmSync(root, { recursive: true, force: true });
		}
	});

	function createRoot(): string {
		const root = mkdtempSync(join(tmpdir(), "volt-skill-ignore-"));
		roots.push(root);
		return root;
	}

	function writeSkill(directory: string, name: string): void {
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, "SKILL.md"),
			`---\nname: ${name}\ndescription: Test skill ${name}.\n---\n\nBody.\n`,
		);
	}

	function loadedNames(root: string): string[] {
		return loadSkillsFromDir({ dir: root, source: "test" })
			.skills.map((skill) => skill.name)
			.sort();
	}

	it("applies an un-anchored pattern in a nested ignore file at any depth below it", () => {
		const root = createRoot();
		mkdirSync(join(root, "group"), { recursive: true });
		writeFileSync(join(root, "group", ".gitignore"), "drafts\n");
		writeSkill(join(root, "group", "drafts"), "direct-draft");
		writeSkill(join(root, "group", "deeper", "drafts"), "nested-draft");
		writeSkill(join(root, "group", "kept"), "kept");
		// The nested file's patterns do not reach its siblings.
		writeSkill(join(root, "drafts"), "outside-draft");

		expect(loadedNames(root)).toEqual(["kept", "outside-draft"]);
	});

	it("keeps an anchored pattern in a nested ignore file at that file's own level", () => {
		const root = createRoot();
		mkdirSync(join(root, "group"), { recursive: true });
		writeFileSync(join(root, "group", ".gitignore"), "/drafts\n");
		writeSkill(join(root, "group", "drafts"), "direct-draft");
		writeSkill(join(root, "group", "deeper", "drafts"), "nested-draft");

		expect(loadedNames(root)).toEqual(["nested-draft"]);
	});

	it("reads an escaped leading exclamation mark as a literal name, not a negation", () => {
		const root = createRoot();
		writeFileSync(join(root, ".gitignore"), "\\!literal\n");
		writeSkill(join(root, "!literal"), "bang-skill");
		writeSkill(join(root, "plain"), "plain");

		expect(loadedNames(root)).toEqual(["plain"]);
	});
});
