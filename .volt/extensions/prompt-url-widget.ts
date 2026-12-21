import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { defineManifest, type ExtensionAPI, type ExtensionContext } from "@hansjm10/volt-coding-agent";
import type { UiNode } from "@hansjm10/volt-protocol";

import type { PromptPanel } from "../../packages/coding-agent/src/core/extensions/thread-panel.ts";

export const threadMode = "prompt-panel";
type PanelContext = ExtensionContext & { promptPanel?: PromptPanel };

const PR_PROMPT_PATTERN = /^\s*You are given one or more GitHub PR URLs:\s*(\S+)/im;
const ISSUE_PROMPT_PATTERN = /^\s*Analyze GitHub issue\(s\):\s*(\S+)/im;
const ADVISORY_PROMPT_PATTERN = /^\s*Update a GitHub security advisory for publication:\s*(\S+)/im;

type PromptMatch = {
	kind: "pr" | "issue" | "advisory";
	target: string;
};

type GhMetadata = {
	title?: string;
	detail?: string;
	displayUrl?: string;
	author?: {
		login?: string;
		name?: string | null;
	};
};

type GitHubAdvisoryMetadata = {
	ghsa_id?: string;
	summary?: string;
	severity?: string;
	state?: string;
	html_url?: string;
	cve_id?: string | null;
};

type AdvisoryRef = {
	owner: string;
	repo: string;
	ghsaId: string;
	url: string;
};

function extractPromptMatch(prompt: string): PromptMatch | undefined {
	const prMatch = prompt.match(PR_PROMPT_PATTERN);
	if (prMatch?.[1]) {
		return { kind: "pr", target: prMatch[1].trim() };
	}

	const issueMatch = prompt.match(ISSUE_PROMPT_PATTERN);
	if (issueMatch?.[1]) {
		return { kind: "issue", target: issueMatch[1].trim() };
	}

	const advisoryMatch = prompt.match(ADVISORY_PROMPT_PATTERN);
	if (advisoryMatch?.[1]) {
		return { kind: "advisory", target: advisoryMatch[1].trim() };
	}

	return undefined;
}

function getPromptLabel(kind: PromptMatch["kind"]): string {
	if (kind === "pr") return "PR";
	if (kind === "issue") return "Issue";
	return "Advisory";
}

function parseAdvisoryUrl(value: string): AdvisoryRef | undefined {
	const match = value.match(
		/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/security\/advisories\/(GHSA-[A-Za-z0-9-]+)(?:[/?#].*)?$/i,
	);
	if (!match?.[1] || !match[2] || !match[3]) return undefined;
	return {
		owner: match[1],
		repo: match[2],
		ghsaId: match[3],
		url: `https://github.com/${match[1]}/${match[2]}/security/advisories/${match[3]}`,
	};
}

function unquoteYamlValue(value: string): string {
	const trimmed = value.trim();
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function resolveDraftPath(cwd: string, target: string): string {
	if (target === "~") return homedir();
	if (target.startsWith("~/")) return resolve(homedir(), target.slice(2));
	return resolve(cwd, target);
}

async function readAdvisoryRefFromDraft(cwd: string, target: string): Promise<AdvisoryRef | undefined> {
	try {
		const content = await readFile(resolveDraftPath(cwd, target), "utf8");
		const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
		const body = frontmatter?.[1] ?? content;
		const urlMatch = body.match(/^advisory_url:\s*(.+)$/m);
		if (!urlMatch?.[1]) return undefined;
		return parseAdvisoryUrl(unquoteYamlValue(urlMatch[1]));
	} catch {
		return undefined;
	}
}

function formatAdvisoryDetail(advisory: GitHubAdvisoryMetadata): string | undefined {
	const parts = [advisory.ghsa_id, advisory.cve_id ?? undefined, advisory.severity, advisory.state]
		.map((part) => part?.trim())
		.filter((part): part is string => part !== undefined && part.length > 0);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

async function fetchAdvisoryMetadata(
	volt: ExtensionAPI,
	cwd: string,
	target: string,
	signal: AbortSignal,
): Promise<GhMetadata | undefined> {
	const advisoryRef = parseAdvisoryUrl(target) ?? (await readAdvisoryRefFromDraft(cwd, target));
	if (!advisoryRef) return undefined;

	try {
		const result = await volt.exec(
			"gh",
			["api", `repos/${advisoryRef.owner}/${advisoryRef.repo}/security-advisories/${advisoryRef.ghsaId}`],
			{ signal },
		);
		if (result.code !== 0 || !result.stdout) return { displayUrl: advisoryRef.url };
		const advisory = JSON.parse(result.stdout) as GitHubAdvisoryMetadata;
		return {
			title: advisory.summary,
			detail: formatAdvisoryDetail(advisory),
			displayUrl: advisory.html_url ?? advisoryRef.url,
		};
	} catch {
		return { displayUrl: advisoryRef.url };
	}
}

async function fetchGhMetadata(
	volt: ExtensionAPI,
	kind: PromptMatch["kind"],
	target: string,
	cwd: string,
	signal: AbortSignal,
): Promise<GhMetadata | undefined> {
	if (kind === "advisory") {
		return fetchAdvisoryMetadata(volt, cwd, target, signal);
	}

	const args =
		kind === "pr"
			? ["pr", "view", target, "--json", "title,author"]
			: ["issue", "view", target, "--json", "title,author"];

	try {
		const result = await volt.exec("gh", args, { signal });
		if (result.code !== 0 || !result.stdout) return undefined;
		return JSON.parse(result.stdout) as GhMetadata;
	} catch {
		return undefined;
	}
}

function formatAuthor(author?: GhMetadata["author"]): string | undefined {
	if (!author) return undefined;
	const name = author.name?.trim();
	const login = author.login?.trim();
	if (name && login) return `${name} (@${login})`;
	if (login) return `@${login}`;
	if (name) return name;
	return undefined;
}

export const manifest = defineManifest({
	id: "prompt-url-widget",
	displayName: "Prompt URL Widget",
	description: "Shows the GitHub pull request or issue a prompt links to above the editor.",
	permissions: ["exec"],
});

export default function promptUrlWidgetExtension(volt: ExtensionAPI) {
	/** The linked pull request, issue, or advisory as a card above the editor: its title, author or detail, and URL. */
	const showPanel = async (ctx: PanelContext, match: PromptMatch, metadata?: GhMetadata) => {
		const displayTarget = metadata?.displayUrl ?? match.target;
		const detailText = metadata?.detail ?? formatAuthor(metadata?.author);
		const lines: UiNode[] = [];
		if (detailText) lines.push({ type: "text", key: "detail", text: detailText, token: "muted" });
		lines.push({ type: "text", key: "url", text: displayTarget, token: "muted" });
		const node: UiNode = {
			type: "card",
			title: [{ text: metadata?.title ?? displayTarget, token: "accent" }],
			badges: [{ label: getPromptLabel(match.kind) }],
			sections: [{ key: "link", children: lines }],
		};
		const label = getPromptLabel(match.kind);
		const trimmedTitle = metadata?.title?.trim();
		const fallbackName = `${label}: ${match.target}`;
		const desiredFallbackName = `${label}: ${displayTarget}`;
		const desiredName = trimmedTitle ? `${label}: ${trimmedTitle} (${displayTarget})` : desiredFallbackName;
		const replace = [match.target, fallbackName, desiredFallbackName];
		if (ctx.promptPanel) {
			await ctx.promptPanel.show({ key: "prompt-url", panel: { node }, name: { value: desiredName, replace } });
			return;
		}
		ctx.ui.setPanel("prompt-url", { node });
		const currentName = volt.getSessionName()?.trim();
		if (!currentName || replace.includes(currentName)) await volt.setSessionName(desiredName);
	};

	let lookup: AbortController | undefined;
	const updatePromptContext = async (ctx: PanelContext, match: PromptMatch) => {
		lookup?.abort();
		const owner = new AbortController();
		lookup = owner;
		const signal = ctx.signal ? AbortSignal.any([owner.signal, ctx.signal]) : owner.signal;
		await showPanel(ctx, match);
		if (signal.aborted) return;
		void fetchGhMetadata(volt, match.kind, match.target, ctx.cwd, signal)
			.then(async (meta) => {
				if (meta && !signal.aborted && lookup === owner) await showPanel(ctx, match, meta);
			})
			.catch(() => {
				/* The panel may have retired while gh was running. */
			});
	};

	volt.on("before_agent_start", async (event, ctx) => {
		if (!ctx.hasUI) return;
		const match = extractPromptMatch(event.prompt);
		if (match) await updatePromptContext(ctx, match);
	});

	async function* userText(ctx: PanelContext) {
		if (ctx.promptPanel) {
			yield* ctx.promptPanel.userText();
			return;
		}
		const entries = ctx.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			const { content } = entry.message;
			yield typeof content === "string"
				? content
				: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		}
	}

	volt.on("session_start", async (_event, ctx) => {
		lookup?.abort();
		if (!ctx.hasUI) return;
		const initial = lookup;
		for await (const text of userText(ctx)) {
			if (lookup !== initial) return;
			const match = extractPromptMatch(text);
			if (match) return updatePromptContext(ctx, match);
		}
		if (initial === lookup) ctx.ui.setPanel("prompt-url", undefined);
	});
	volt.on("session_shutdown", () => {
		lookup?.abort();
	});
}
