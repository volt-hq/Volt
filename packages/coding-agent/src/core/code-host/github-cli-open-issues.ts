import { type GitHubCliResult, runGitHubCli } from "./github-cli.ts";
import { unavailableReason } from "./github-cli-discovery.ts";
import { resolveGitHubReviewRepository } from "./github-cli-open-pull-requests.ts";
import { parseGitHubIssueUrl } from "./github-identity.ts";
import type { CodeHostOpenIssue, CodeHostOpenIssueListRequest, CodeHostOpenIssueListResult } from "./types.ts";

const MAX_ISSUE_NUMBER = 2_147_483_647;
const MAX_OPEN_LIST_LIMIT = 100;
const MAX_TITLE_CHARS = 512;
const MAX_LOGIN_CHARS = 256;
const MAX_LABEL_CHARS = 128;
/** As many labels and assignees as the query reads of one issue. */
export const GITHUB_ISSUE_MAX_LABELS = 20;
export const GITHUB_ISSUE_MAX_ASSIGNEES = 10;
const MAX_COUNT = 1_000_000_000;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

// An issue's text and comments are not read: a listing names issues, and whoever works on one reads it.
const OPEN_ISSUES_QUERY = `query VoltOpenIssues($owner: String!, $name: String!, $first: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    hasIssuesEnabled
    issues(states: OPEN, first: $first, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      nodes {
        number title url updatedAt viewerDidAuthor
        author { login }
        labels(first: ${GITHUB_ISSUE_MAX_LABELS}) { nodes { name } }
        assignees(first: ${GITHUB_ISSUE_MAX_ASSIGNEES}) { nodes { login } }
        comments { totalCount }
      }
    }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisplayText(value: unknown, maxChars: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= maxChars && !CONTROL_CHARACTER.test(value);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;
}

/** The displayable `key` of each node of a connection, in order; undefined when GitHub withheld the connection. */
function namesOf(connection: unknown, key: string, maxChars: number, maxItems: number): string[] | undefined {
	const nodes = isRecord(connection) ? connection.nodes : undefined;
	if (!Array.isArray(nodes)) return undefined;
	const names: string[] = [];
	for (const node of nodes) {
		const name = isRecord(node) ? node[key] : undefined;
		if (isDisplayText(name, maxChars) && !names.includes(name)) names.push(name);
	}
	return names.slice(0, maxItems);
}

function parseListing(
	data: Record<string, unknown>,
	repository: Record<string, unknown>,
	base: { repository: string; path: string },
	limit: number,
): Extract<CodeHostOpenIssueListResult, { ok: true }> | undefined {
	const connection = repository.issues;
	if (!isRecord(connection)) return undefined;
	const nodes = connection.nodes;
	if (!Array.isArray(nodes) || nodes.length > limit || !isCount(connection.totalCount)) return undefined;
	const login = isRecord(data.viewer) ? data.viewer.login : undefined;
	const viewer = isDisplayText(login, MAX_LOGIN_CHARS) ? login : undefined;
	const numbers = new Set<number>();
	const issues: CodeHostOpenIssue[] = [];
	for (const item of nodes) {
		const locator = isRecord(item) && typeof item.url === "string" ? parseGitHubIssueUrl(item.url) : undefined;
		if (
			!isRecord(item) ||
			!locator ||
			locator.repository !== base.repository ||
			locator.number !== item.number ||
			locator.number > MAX_ISSUE_NUMBER ||
			numbers.has(locator.number) ||
			typeof item.title !== "string"
		) {
			return undefined;
		}
		numbers.add(locator.number);
		// An issue a client could not show by its title is left out.
		if (!isDisplayText(item.title, MAX_TITLE_CHARS)) continue;
		const author = isRecord(item.author) ? item.author.login : undefined;
		const updatedAt = typeof item.updatedAt === "string" ? Date.parse(item.updatedAt) : Number.NaN;
		const labels = namesOf(item.labels, "name", MAX_LABEL_CHARS, GITHUB_ISSUE_MAX_LABELS);
		const assignees = namesOf(item.assignees, "login", MAX_LOGIN_CHARS, GITHUB_ISSUE_MAX_ASSIGNEES);
		const commentCount = isRecord(item.comments) ? item.comments.totalCount : undefined;
		const viewerLogin = viewer?.toLowerCase();
		issues.push({
			number: locator.number,
			title: item.title,
			url: locator.url,
			...(isDisplayText(author, MAX_LOGIN_CHARS) ? { author } : {}),
			...(Number.isSafeInteger(updatedAt) && updatedAt >= 0 ? { updatedAt } : {}),
			...(labels === undefined ? {} : { labels }),
			...(assignees === undefined ? {} : { assignees }),
			...(isCount(commentCount) ? { commentCount } : {}),
			...(typeof item.viewerDidAuthor === "boolean" ? { viewerIsAuthor: item.viewerDidAuthor } : {}),
			...(assignees === undefined || viewerLogin === undefined
				? {}
				: { viewerIsAssigned: assignees.some((assignee) => assignee.toLowerCase() === viewerLogin) }),
		});
	}
	return {
		ok: true,
		repository: base.path,
		...(viewer === undefined ? {} : { viewer: { login: viewer } }),
		issues,
		truncated: connection.totalCount > nodes.length,
		openCount: connection.totalCount,
	};
}

/**
 * The open issues of the repository a numbered review in `cwd` resolves in (the one `listOpenPullRequestsWithGitHubCli`
 * lists), most recently updated first: what names each issue, never what it says. A response that names another
 * repository, or is malformed, fails the whole list; an issue whose title could not be shown is left out, and so
 * is any detail GitHub did not answer. A repository with issues turned off answers `issues_disabled`.
 */
export async function listOpenIssuesWithGitHubCli(
	request: CodeHostOpenIssueListRequest,
): Promise<CodeHostOpenIssueListResult> {
	const { cwd, limit, signal } = request;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_OPEN_LIST_LIMIT) {
		return { ok: false, reason: "provider_error" };
	}
	try {
		const target = await resolveGitHubReviewRepository(cwd, signal);
		if (!target) return { ok: false, reason: "unsupported_repository" };
		const { base, owner, name } = target;
		const result: GitHubCliResult = await runGitHubCli(["api", "graphql", "--hostname", base.host, "--input", "-"], {
			cwd,
			input: JSON.stringify({ query: OPEN_ISSUES_QUERY, variables: { owner, name, first: limit } }),
			signal,
			stdoutMaxBytes: 512 * 1024,
			stderrMaxBytes: 32 * 1024,
			timeoutMs: 15_000,
			cancellationMessage: "GitHub issue listing was cancelled.",
		});
		// `gh api graphql` exits non-zero when GitHub withholds any field, and still prints the rest.
		let parsed: unknown;
		if (!result.outputLimited && !result.timedOut) {
			try {
				parsed = JSON.parse(result.stdout.toString("utf8"));
			} catch {
				parsed = undefined;
			}
		}
		const data = isRecord(parsed) ? parsed.data : undefined;
		const repository = isRecord(data) ? data.repository : undefined;
		if (!isRecord(data) || !isRecord(repository)) {
			return {
				ok: false,
				reason: result.ok
					? "invalid_response"
					: unavailableReason(result.stderr, result.outputLimited, result.timedOut),
			};
		}
		if (repository.hasIssuesEnabled === false) return { ok: false, reason: "issues_disabled" };
		return (
			parseListing(data, repository, { repository: target.repository, path: base.path }, limit) ?? {
				ok: false,
				reason: "invalid_response",
			}
		);
	} catch {
		return { ok: false, reason: signal?.aborted ? "cancelled" : "provider_error" };
	}
}
