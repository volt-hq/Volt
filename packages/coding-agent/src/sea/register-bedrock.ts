import { setBedrockProviderLoader } from "@hansjm10/volt-ai";

// The bundle cannot import the provider by path. A literal import() keeps the AWS SDK out of startup until the
// first Bedrock request (AGENTS.md lists this file among the inline-import exceptions).
setBedrockProviderLoader(() =>
	import("@hansjm10/volt-ai/bedrock-provider").then((module) => module.bedrockProviderModule),
);
