// Adapter to Volt's existing code-host providers, run from the configured
// source launcher's trusted coding-agent directory, not the checkout.
import { readFileSync } from "node:fs";
import {
	codeHostPullRequestDiscoveryProvider,
	listCodeHostPullRequestStatusProviders,
} from "./src/core/code-host/registry.ts";
import { resolveIrohRemoteWorkspaceProjectTrusted } from "./src/core/remote/iroh/host-policy.ts";
import { ProjectTrustStore } from "./src/core/trust-manager.ts";

const input = JSON.parse(readFileSync(0, "utf8"));
const signal = AbortSignal.timeout(15000);
let result = { state: "unavailable" };
if (Array.isArray(input.pullRequests)) {
	const { provider, host, pullRequests } = input;
	const source = listCodeHostPullRequestStatusProviders().find((p) => p.id === provider);
	if (source)
		result = await source.refreshPullRequestStatuses({
			cwd: process.env.VOLT_CODING_AGENT_DIR,
			host,
			pullRequests,
			signal,
		});
} else if (
	resolveIrohRemoteWorkspaceProjectTrusted(input.workspace, {
		resourcesRoot: input.root,
		trustStore: new ProjectTrustStore(process.env.VOLT_CODING_AGENT_DIR),
	})
) {
	result = await codeHostPullRequestDiscoveryProvider.discoverPullRequest({
		cwd: input.cwd,
		branch: input.branch,
		headOid: input.headOid,
		review: input.review,
		signal,
	});
	if (result.state === "resolved") {
		const { providerId, repository, number, title, status, matchedHeadOid } = result.pullRequest;
		result = {
			state: "resolved",
			pullRequest: {
				provider: providerId,
				repository: { host: repository.host, path: repository.path },
				number,
				title,
				status,
				matchedHeadOid,
			},
		};
	}
}
process.stdout.write(JSON.stringify(result));
