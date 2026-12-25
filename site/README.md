# Volt site (volt-cli.dev)

Marketing landing page, documentation, and install scripts for Volt, built with Astro + Starlight.

The public project and release repository is
[`volt-hq/Volt`](https://github.com/volt-hq/Volt). Volt is maintained and
distributed by Jordan Hans and derived from Mario Zechner's Pi project under
the MIT License.

- `src/pages/index.astro` — marketing landing page. Its product screenshots are served from `/docs-images/`, which `scripts/sync-docs.mjs` copies from `packages/coding-agent/docs/images/`; recapture them there so the docs and landing page stay in step.
- `src/styles/site.css` — shared light theme tokens, navigation, and footer for the landing page, blog, and legal pages. `src/styles/starlight.css` gives the docs' light theme the same paper, ink, accent, and rule colors.
- `src/components/VoltCast.astro` — the Volt CLI, daemon, Iroh, and Volt App characters used as the landing page's architecture diagram. The SVG is the rest pose of the character components in the private `volt-hq/volt-showcase-video` repository (`src/characters/`); update it from there.
- `src/pages/privacy.md` and `src/pages/terms.md` — public policy pages at `/privacy` and `/terms`, using `src/layouts/LegalShell.astro`. The initial text is a draft pending release-owner/legal review; do not merge or deploy it before that review. Confirm actual collection, SDK disclosures, retention, international-processing obligations, and subscription terms. Submission copy and unresolved owner decisions are in `volt-app/docs/app-store-submission.md` in the companion app repository. Merging site changes to `main` can publish them automatically.
- `src/pages/support.md` — support page at `/support`, the App Store Connect Support URL for the Volt-CLI app. It must keep a direct contact method (App Review Guideline 1.5).
- `src/content/blog/` — Markdown or MDX blog posts published under `/blog/`. Posts with `draft: true` are visible during local development but excluded from production builds; the landing-page Blog link appears after the first post is published. Published posts are also listed in `/rss.xml`.
- `packages/coding-agent/docs/` — the documentation source of truth. `scripts/sync-docs.mjs` copies it into the Starlight content collection at build time, deriving the sidebar and redirects from `docs.json`. Do not edit `src/content/docs/docs/` or `src/generated/`; both are generated and gitignored.
- The sync step preserves the canonical package identities used by the source documentation, including `@hansjm10/volt-coding-agent`.
- `public/volt-icon.png` — site copy of the companion app icon, used as the favicon. Keep it synchronized with `volt-app/Volt/Assets.xcassets/AppIcon.appiconset/AppIcon.png`.
- `public/volt-mark.svg` — the Volt bolt without the app icon's tile, used in the navigation of the landing page, blog, legal pages, and docs. Traced from `volt-icon.png` (the `Bolt` component in `volt-hq/volt-showcase-video`).
- `public/media/volt-terminal-to-iphone.mp4` — 27-second silent demo linked from the repository README. The Volt CLI fixes a failing test, then the same session continues on the iPhone simulator using a scripted local provider.
- `public/media/volt-showcase.mp4`, `public/media/volt-showcase-poster.jpg` — animated showcase behind "Watch the 64-second tour" in the landing page's terminal-to-phone section (64 s, 1080p H.264/AAC, burned-in captions, Gemini TTS voices, Lyria music). Rendered from the private `volt-hq/volt-showcase-video` repository, which also holds the editable project, stems, and SRT/VTT captions; replace both files together. It replaces the earlier remote-access explainer.
- `public/install.sh`, `public/install.ps1` — served at `https://volt-cli.dev/install.sh` and `/install.ps1`. The shell installer defaults to `npm install -g --ignore-scripts`; `VOLT_INSTALL_METHOD=binary` fetches a standalone binary from GitHub Releases instead (binary builds do not support `volt daemon`).
- `public/store/catalog.json` — the default `/store` package catalog (schema version 2), served at `https://volt-cli.dev/store/catalog.json` (`DEFAULT_STORE_CATALOG_URL` in `packages/coding-agent/src/store/catalog.ts`). Add or update store packages here by pull request; changes go live when the site deploys. Each entry pins a reviewed commit (`source` is `git:https://github.com/<owner>/<repo>@<40-character commit>`, the commit in `review.commit`), repeats the package's manifest `id`, `displayName` (as `name`), `version`, and `permissions`, and carries a review record (`commit`, `reviewer`, `date`, `notes`). Moving a pin needs a new review record. A store package locks its dependencies in `package-lock.json` and contains plain files (no submodules, symbolic links, or Git LFS). Volt installs and updates a catalog package only at its pin. The **Store catalog** workflow (`scripts/validate-store-catalog.mjs`) checks every entry against its pinned commit without running package code.
- `public/_headers`, `public/_redirects` — Cloudflare Pages config (`/install` → `/install.sh`, `/github` → repo).

## Development

```bash
npm install --ignore-scripts
npm run dev        # syncs docs, then serves at localhost:4321
npm run build      # syncs docs, builds to dist/, then checks spacing and doc links
npm run check      # syncs docs, generates Astro's types, then type-checks src/
```

`npm run check` type-checks the `.astro` components and TypeScript under `src/` with `tsc`. TypeScript 7.1 reads `.astro` files through the [`@astrojs/ts-content-mapper`](https://www.npmjs.com/package/@astrojs/ts-content-mapper) content mapper registered in `tsconfig.json`. A content mapper runs code from `node_modules` during compilation, so the script passes `--runExternalCode`; without that flag `tsc` reports TS18068. The build does not type-check, and no CI job runs this yet.

The spacing regression checks run against the production HTML, where whitespace
compression can remove separators around inline links and code. After a build,
rerun them with `node --test test/spacing.test.mjs` from this directory.

`npm run sync-docs` checks relative Markdown link targets against the checkout. Published pages and images stay on the site; links to repository files and directories open on GitHub. Run `node --test test/docs-links.test.mjs` to test link generation without building the site.

Docs edits go in `packages/coding-agent/docs/`; re-run `npm run sync-docs` (or restart dev) to pick them up. Add each new page to `docs.json` with a `title`, `path`, and unique `description`. Starlight uses the description for search snippets and link previews.

Blog posts go in `src/content/blog/` and require `title`, `description`, and `publishedAt` frontmatter. `author` defaults to Jordan Hans, `tags` defaults to an empty list, and `draft` defaults to `false`. Add the `diary` tag to show the shared footer note about writing the entry yourself and using AI for editing. Set optional `image` to a public-root path for a 1200×630 hero/social card and provide `imageAlt`; the post page, blog index, Open Graph, Twitter, and structured data all use it. Start posts with `draft: true`, review them through the local development server (`npm run dev`), then remove the flag to publish.

## Deploying to Cloudflare (Workers Builds)

The site deploys as an assets-only Worker (`wrangler.jsonc`, no server code). One-time setup in the Cloudflare dashboard (Workers & Pages → Create → import the `volt-hq/Volt` repository):

1. Project name: `volt-site`.
2. Build configuration:
   - Root directory: `site`
   - Build command: `npm ci --ignore-scripts && npm run build`
   - Deploy command: `npx wrangler deploy`
3. Set the production branch to `main`. Optionally restrict builds to the `site/` and `packages/coding-agent/docs/` paths (Settings → Builds → Build watch paths) so unrelated commits don't redeploy.
4. Custom domain: after the first deploy, add `volt-cli.dev` under the Worker's Settings → Domains & Routes (the domain must be on Cloudflare DNS or delegated there).

5. With both hostnames proxied, add a **Single Redirect** under the zone’s **Rules → Redirect Rules**. The assets-only Worker’s [`_redirects` file](https://developers.cloudflare.com/workers/static-assets/redirects/) cannot match hostnames. Use a **301** with **Preserve query string** enabled:
   - Match: `(http.host eq "www.volt-cli.dev") or (http.host eq "volt-cli.dev" and not ssl)`
   - Dynamic destination: `concat("https://volt-cli.dev", http.request.uri.path)`
   - Verify `curl -I 'https://www.volt-cli.dev/docs/quickstart/?ref=test'` redirects to `https://volt-cli.dev/docs/quickstart/?ref=test` and the HTTPS destination returns 200.

Every push to `main` that touches the site or docs then deploys automatically. The checked-in Worker configuration disables `workers_dev` and `preview_urls`, so do not expect public PR preview URLs. Review changes locally with `npm run dev` (including draft blog posts), or use `npm run preview` to inspect an existing production build. Manual deploys also work locally with `npm run deploy` (needs `wrangler login`); neither deployment nor enabling public previews is part of the local review process.

## Beta launch checklist

The install paths reference artifacts that must exist before the site goes live:

- [x] Bootstrap and publish `@hansjm10/volt-coding-agent@0.1.0` with the npm
  `beta` dist-tag (`install.sh` default path and the documented npm install).
- [x] Publish `v0.1.0` so `build-binaries.yml` creates the GitHub Release with
  platform archives (`VOLT_INSTALL_METHOD=binary` path). Future releases use
  the owner-dispatched GitHub-native release workflows.
- [ ] After both exist, smoke-test: `curl -fsSL https://volt-cli.dev/install.sh | sh` on macOS/Linux and `irm https://volt-cli.dev/install.ps1 | iex` on Windows.
