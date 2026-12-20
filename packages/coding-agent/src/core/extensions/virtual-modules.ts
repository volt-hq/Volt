/** Jiti and the host namespaces are needed only when evaluating an extension file. */
import { createRequire } from "node:module";
import * as agentCore from "@hansjm10/volt-agent-core";
import * as ai from "@hansjm10/volt-ai";
import * as oauth from "@hansjm10/volt-ai/oauth";
import * as protocol from "@hansjm10/volt-protocol";
import * as typebox from "typebox";
import * as compile from "typebox/compile";
import * as value from "typebox/value";
import type * as interactive from "../../modes/interactive/interactive-mode.ts";
import * as sdk from "../../sdk-exports.ts";

export { createJiti } from "jiti/static";

declare const __VOLT_STANDALONE__: boolean | undefined;

// Jiti serves both imports and synchronous require(). Keep the SDK's live bindings and let extensions
// enumerate its exports without loading the terminal. Only reading InteractiveMode needs the actual class.
const bundledSdk: typeof sdk & Pick<typeof interactive, "InteractiveMode"> = Object.create(null, {
	...Object.getOwnPropertyDescriptors(sdk),
	InteractiveMode: {
		enumerable: true,
		get() {
			// esbuild keeps this literal require as a synchronous initializer inside the standalone executable.
			if (typeof __VOLT_STANDALONE__ !== "undefined" && __VOLT_STANDALONE__) {
				return (require("../../modes/interactive/interactive-mode.js") as typeof interactive).InteractiveMode;
			}
			// The npm bundle gives the same split module a stable filename beside this chunk.
			return (createRequire(import.meta.url)("./interactive-mode.js") as typeof interactive).InteractiveMode;
		},
	},
});

/** Share host instances across extensions while each extension's own files reload independently. */
export const virtualModules: Record<string, unknown> = {
	typebox,
	"typebox/compile": compile,
	"typebox/value": value,
	"@sinclair/typebox": typebox,
	"@sinclair/typebox/compile": compile,
	"@sinclair/typebox/value": value,
	"@hansjm10/volt-agent-core": agentCore,
	"@hansjm10/volt-ai": ai,
	"@hansjm10/volt-ai/oauth": oauth,
	"@hansjm10/volt-protocol": protocol,
	"@hansjm10/volt-coding-agent": bundledSdk,
};
