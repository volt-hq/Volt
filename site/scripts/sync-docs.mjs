// Syncs packages/coding-agent/docs into the Starlight content collection.
//
// - Copies exactly the .md files listed in docs.json navigation to
//   src/content/docs/docs/<name>.md, adding Starlight titles and descriptions
//   from docs.json. Docs not in the navigation are
//   development-facing and never become site routes; links to them resolve to
//   the GitHub repo.
// - Checks relative links against the checkout. Published docs stay local;
//   repository files and directories link to their GitHub blob or tree.
// - Copies the images/ directory to public/docs-images and rewrites image
//   references (markdown and raw <img> HTML) to that absolute path, since
//   relative paths break against trailing-slash routes.
// - Emits src/generated/sidebar.json and src/generated/redirects.json for
//   astro.config.mjs, derived from docs.json navigation and redirects.
//
// packages/coding-agent/docs/docs.json stays the single source of truth for
// navigation; this script has no nav configuration of its own.

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const siteRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(siteRoot, "..");
const docsSource = join(repoRoot, "packages", "coding-agent", "docs");
const contentOut = join(siteRoot, "src", "content", "docs", "docs");
const generatedOut = join(siteRoot, "src", "generated");

const GITHUB_REPO = "https://github.com/volt-hq/Volt";

const manifest = JSON.parse(readFileSync(join(docsSource, "docs.json"), "utf8"));

const docs = manifest.navigation.flatMap((section) => section.items);
const availableDocs = new Set(readdirSync(docsSource));
const descriptions = new Set();
for (const { path: file, description } of docs) {
  if (typeof description !== "string" || !description.trim()) {
    throw new Error(`docs.json needs a description for ${file}`);
  }
  if (descriptions.has(description.trim())) {
    throw new Error(`docs.json repeats another page's description for ${file}`);
  }
  descriptions.add(description.trim());
  if (!availableDocs.has(file)) {
    throw new Error(`docs.json navigation lists a missing doc: ${file}`);
  }
}
// index.md collapses to the folder route (/docs/), everything else is /docs/<name>.
const slugFor = (file) => (basename(file, ".md") === "index" ? "docs" : `docs/${basename(file, ".md")}`);
const publishedDocs = new Set(docs.map((item) => item.path));

rmSync(contentOut, { recursive: true, force: true });
mkdirSync(contentOut, { recursive: true });
mkdirSync(generatedOut, { recursive: true });

const escapeYaml = (s) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function rewriteLink(target, sourceFile) {
  if (/^(?:[a-z][a-z0-9+.-]*:|[/#?])/i.test(target)) return target;

  const url = new URL(target, pathToFileURL(join(docsSource, sourceFile)));
  const file = fileURLToPath(url);
  const repoPath = relative(repoRoot, file).split(sep).join("/");
  if (repoPath === ".." || repoPath.startsWith("../") || isAbsolute(repoPath)) {
    throw new Error(`${sourceFile}: link outside the repository: ${target}`);
  }
  const entry = statSync(file, { throwIfNoEntry: false });
  if (!entry) throw new Error(`${sourceFile}: missing link target: ${target}`);

  const docPath = relative(docsSource, file).split(sep).join("/");
  const suffix = url.search + url.hash;
  if (publishedDocs.has(docPath)) return `/${slugFor(docPath)}/${suffix}`;
  if (docPath.startsWith("images/")) return `/docs-images/${docPath.slice("images/".length)}${suffix}`;

  const path = repoPath.split("/").map(encodeURIComponent).join("/");
  return `${GITHUB_REPO}/${entry.isDirectory() ? "tree" : "blob"}/main/${path}${suffix}`;
}

const sidebarEntries = new Map();

for (const { path: file, title: navTitle, description } of docs) {
  let body = readFileSync(join(docsSource, file), "utf8");
  let title = navTitle;

  const h1 = body.match(/^#\s+(.+?)\s*$/m);
  if (h1) {
    title ??= h1[1];
    // Starlight renders the frontmatter title as the page H1; drop the
    // markdown one so it does not appear twice.
    body = body.replace(h1[0], "").replace(/^\s+/, "");
  }
  title ??= basename(file, ".md");

  // Skip code examples, including JavaScript calls like `tools["name"](args)`.
  body = body.replace(
    /(`+|~{3,})[\s\S]*?\1|\]\(([^)\s]+)\)|src="((?:\.\/)?images\/[^"\n]+)"/g,
    (match, code, target, image) => {
      if (code) return match;
      if (image) return `src="${rewriteLink(image, file)}"`;
      return `](${rewriteLink(target, file)})`;
    },
  );

  const frontmatter = `---\ntitle: ${escapeYaml(title)}\ndescription: ${escapeYaml(description.trim())}\n---\n\n`;
  writeFileSync(join(contentOut, file), frontmatter + body);
  sidebarEntries.set(file, { label: title, slug: slugFor(file) });
}

cpSync(join(docsSource, "images"), join(siteRoot, "public", "docs-images"), { recursive: true });

const sidebar = manifest.navigation.map((section) => ({
  label: section.title,
  items: section.items.map((item) => sidebarEntries.get(item.path) ?? { label: item.title, slug: slugFor(item.path) }),
}));

const redirects = {};
for (const r of manifest.redirects ?? []) {
  redirects[`/docs/${basename(r.from, ".md")}`] = `/docs/${basename(r.to, ".md")}/`;
}

writeFileSync(join(generatedOut, "sidebar.json"), JSON.stringify(sidebar, null, 2));
writeFileSync(join(generatedOut, "redirects.json"), JSON.stringify(redirects, null, 2));

console.log(`Synced ${docs.length} docs pages, ${sidebar.length} sidebar sections.`);
