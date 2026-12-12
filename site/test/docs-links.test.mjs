import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Run the real sync in a small checkout without touching the developer's generated files.
function sync(t, markdown) {
  const root = mkdtempSync(join(tmpdir(), "volt-docs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const docs = join(root, "packages/coding-agent/docs");
  const script = join(root, "site/scripts/sync-docs.mjs");
  for (const dir of ["site/scripts", "packages/coding-agent/docs/images", "packages/coding-agent/examples", "packages/ai/src"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  copyFileSync(new URL("../scripts/sync-docs.mjs", import.meta.url), script);
  const items = ["index", "usage"].map((name) => ({ title: name, path: `${name}.md`, description: name }));
  writeFileSync(join(docs, "docs.json"), JSON.stringify({ navigation: [{ title: "Docs", items }] }));
  writeFileSync(join(docs, "index.md"), "# Overview");
  writeFileSync(join(docs, "usage.md"), markdown);
  writeFileSync(join(docs, "images/demo.png"), "");
  writeFileSync(join(root, "packages/ai/src/types.ts"), "");
  writeFileSync(join(root, "packages/coding-agent/examples/config.json"), "{}");
  execFileSync(process.execPath, [script], { stdio: "pipe" });
  return readFileSync(join(root, "site/src/content/docs/docs/usage.md"), "utf8");
}

test("sync resolves repository files and directories relative to the original Markdown", (t) => {
  const result = sync(
    t,
    "[Types](../../ai/src/types.ts#L12) [Config](../examples/config.json) [Examples](../examples) [All](../examples/)",
  );
  const github = "https://github.com/volt-hq/Volt";
  assert.ok(result.includes(`[Types](${github}/blob/main/packages/ai/src/types.ts#L12)`));
  assert.ok(result.includes(`[Config](${github}/blob/main/packages/coding-agent/examples/config.json)`));
  for (const label of ["Examples", "All"]) {
    assert.ok(result.includes(`[${label}](${github}/tree/main/packages/coding-agent/examples)`));
  }
});

test("published docs and images stay local; external links, anchors and code stay literal", (t) => {
  const literal = "[Here](#usage) [Blog](/blog/) [Other](https://example.org/a.ts) `tools[\"get-file\"](args)`";
  const result = sync(t, `[Home](./index.md#start) ![](images/demo.png) ${literal}`);
  assert.ok(result.includes(`[Home](/docs/#start) ![](/docs-images/demo.png) ${literal}`));
});

test("sync checks image sources but leaves examples inside code fences alone", (t) => {
  const example = '```html\n<img src="images/not-a-file.png">\n```';
  const result = sync(t, `<img src="./images/demo.png">\n\n${example}`);
  assert.ok(result.includes(`<img src="/docs-images/demo.png">\n\n${example}`));
});

test("sync rejects paths outside the checkout", (t) => {
  assert.throws(() => sync(t, "[Outside](../../../../outside.ts)"), /usage\.md.*outside the repository/);
});

test("sync reports the referring document and missing target", (t) => {
  assert.throws(() => sync(t, "[Broken](../examples/missing.ts)"), /usage\.md.*\.\.\/examples\/missing\.ts/);
});
