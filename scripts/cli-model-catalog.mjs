/** The CLI needs model helpers for display before it needs the generated provider catalog.
 * The public SDK (including browser builds) keeps its ordinary ESM implementation. */
export function cliModelCatalog(standalone) {
	return {
		name: "cli-model-catalog",
		setup(build) {
			build.onLoad({ filter: /[\\/]packages[\\/]ai[\\/]dist[\\/]model-catalog\.js$/ }, () => ({
				loader: "js",
				contents: standalone
					? 'export function loadModelCatalog() { return require("./models.generated.js").MODELS; }'
					: 'import { createRequire } from "node:module"; export function loadModelCatalog() { return createRequire(import.meta.url)("./models.generated.js").MODELS; }',
			}));
		},
	};
}
