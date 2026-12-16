import { azureDevOpsCodeHostIdentity } from "./azure-devops-identity.ts";
import { githubCodeHostIdentity } from "./github-identity.ts";
import type { CodeHostIdentity, CodeHostTerms } from "./types.ts";

/** The vocabulary of a provider that names nothing of its own. */
export const DEFAULT_CODE_HOST_TERMS: Readonly<CodeHostTerms> = Object.freeze({
	pullRequest: "Pull Request",
	pullRequests: "Pull Requests",
	pullRequestPrefix: "#",
	open: "Open",
	check: "Check",
	checks: "Checks",
	merge: "Merge",
	merged: "Merged",
	issue: "Issue",
	issues: "Issues",
	issuePrefix: "#",
});

const TERM_MAX_CHARS = 48;
const NAME_MAX_CHARS = 64;
const PREFIX_MAX_CHARS = 4;

function isLabel(value: unknown, maxChars: number): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= maxChars && !/[\u0000-\u001f\u007f]/u.test(value)
	);
}

/**
 * A provider's display name and complete vocabulary, as a client shows them. A term the provider leaves out, or
 * one a client could not show, takes the default; an unusable name falls back to the provider id.
 */
export function describeCodeHost(identity: Pick<CodeHostIdentity, "id" | "displayName" | "terms">): {
	name: string;
	terms: CodeHostTerms;
} {
	const term = (key: Exclude<keyof CodeHostTerms, "pullRequestPrefix" | "issuePrefix">): string => {
		const value = identity.terms?.[key];
		return isLabel(value, TERM_MAX_CHARS) ? value : DEFAULT_CODE_HOST_TERMS[key];
	};
	const prefix = (key: "pullRequestPrefix" | "issuePrefix"): string => {
		const value = identity.terms?.[key];
		return isLabel(value, PREFIX_MAX_CHARS) && !/\s/u.test(value) ? value : DEFAULT_CODE_HOST_TERMS[key];
	};
	return {
		name: isLabel(identity.displayName, NAME_MAX_CHARS) ? identity.displayName : identity.id,
		terms: {
			pullRequest: term("pullRequest"),
			pullRequests: term("pullRequests"),
			pullRequestPrefix: prefix("pullRequestPrefix"),
			open: term("open"),
			check: term("check"),
			checks: term("checks"),
			merge: term("merge"),
			merged: term("merged"),
			issue: term("issue"),
			issues: term("issues"),
			issuePrefix: prefix("issuePrefix"),
		},
	};
}

/**
 * Identity rules for every registered provider. Kept apart from the provider registry so persisted-data
 * validation (including the session-store worker) never loads provider CLIs or network transports.
 */
const identities: CodeHostIdentity[] = [githubCodeHostIdentity, azureDevOpsCodeHostIdentity];

export function findCodeHostIdentity(providerId: string): CodeHostIdentity | undefined {
	return identities.find((identity) => identity.id === providerId);
}

/** The pull request a web URL names, by the first registered provider that recognizes the URL. */
export function parseCodeHostPullRequestUrl(url: string): { url: string; number: number } | undefined {
	for (const identity of identities) {
		const pullRequest = identity.parsePullRequestUrl(url);
		if (pullRequest) return pullRequest;
	}
	return undefined;
}

/** Register identity rules for an additional provider. Returns a function that removes them again. */
export function registerCodeHostIdentity(identity: CodeHostIdentity): () => void {
	if (findCodeHostIdentity(identity.id)) {
		throw new Error(`Code-host provider ${JSON.stringify(identity.id)} is already registered.`);
	}
	identities.push(identity);
	return () => {
		const index = identities.indexOf(identity);
		if (index >= 0) identities.splice(index, 1);
	};
}
