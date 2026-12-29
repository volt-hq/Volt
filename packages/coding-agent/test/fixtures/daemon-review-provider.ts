// Preloaded only in the private daemon harness. Keep provider selection, Git
// and session persistence real, but serve PR metadata and refs entirely locally.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeGitHubRemoteUrl, githubCliCodeHostProvider } from "../../src/core/code-host/index.ts";

const remoteUrl = process.env.VOLT_TEST_REVIEW_REMOTE;
if (remoteUrl) {
	const repository = canonicalizeGitHubRemoteUrl("https://github.com/example/project.git")!;
	githubCliCodeHostProvider.canonicalizeRemoteUrl = (url) => (url === remoteUrl ? repository : null);
	githubCliCodeHostProvider.resolvePullRequestCheckout = async ({ number }) => {
		if (number !== "414") throw new Error("Unexpected PR number");
		return {
			ok: true,
			target: {
				pullRequest: {
					provider: "github",
					number: 414,
					url: "https://github.com/example/project/pull/414",
					title: "Review the change",
					repository: repository.path,
					headRefName: "topic",
					headRefOid: readFileSync(join(remoteUrl, "head-oid"), "utf8"),
				},
				repository,
				headRepository: repository,
				remote: "origin",
				remoteUrl,
				headRef: "refs/pull/414/head",
			},
		};
	};
}
