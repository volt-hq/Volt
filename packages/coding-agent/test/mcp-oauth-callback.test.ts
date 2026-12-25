import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { McpOAuthStore } from "../src/core/mcp/oauth-store.ts";
import { handleMcpCommand } from "../src/mcp-cli.ts";

const MCP_URL = "https://api.example/mcp";
const ISSUER = "https://auth.example";

/** Opens the page the command asks for; each test sets how the authorization server answers. */
const browser = vi.hoisted(() => ({ open: (_url: string): void => undefined }));
vi.mock("../src/utils/open-browser.ts", () => ({ openBrowser: (url: string) => browser.open(url) }));

/** An authorization server that says whether its answers name it (RFC 9207), and the codes redeemed there. */
function stubAuthorizationServer(namesItself: boolean, issuer = ISSUER): { redeemed: string[] } {
	const redeemed: string[] = [];
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname.includes("oauth-protected-resource")) {
			return Response.json({ resource: MCP_URL, authorization_servers: [ISSUER] });
		}
		if (url.pathname.includes("oauth-authorization-server")) {
			return Response.json({
				issuer,
				authorization_endpoint: `${ISSUER}/authorize`,
				token_endpoint: `${ISSUER}/token`,
				registration_endpoint: `${ISSUER}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
				...(namesItself ? { authorization_response_iss_parameter_supported: true } : {}),
			});
		}
		if (url.href === `${ISSUER}/register`) {
			return Response.json({ ...JSON.parse(String(init?.body)), client_id: "client" }, { status: 201 });
		}
		if (url.href === `${ISSUER}/token`) {
			redeemed.push(new URLSearchParams(String(init?.body)).get("code") ?? "");
			return Response.json({ access_token: "access", token_type: "Bearer" });
		}
		throw new Error(`Unexpected fetch URL: ${url.href}`);
	});
	return { redeemed };
}

let agentDir: string;
let printed: string[];
beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "volt-mcp-callback-"));
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			servers: { remote: { transport: "streamable-http", url: MCP_URL, auth: { type: "oauth" } } },
		}),
	);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	printed = [];
	vi.spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
	vi.spyOn(console, "error").mockImplementation((line: unknown) => void printed.push(String(line)));
});
afterEach(() => {
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(agentDir, { recursive: true, force: true });
});

/** Runs `volt mcp auth remote`, with the authorization server sending the browser back with `answer`. */
async function signIn(answer: Record<string, string>): Promise<{ output: string; signedIn: boolean }> {
	browser.open = (target) => {
		const authorization = new URL(target).searchParams;
		const callback = new URL(authorization.get("redirect_uri") ?? "");
		callback.search = new URLSearchParams({ state: authorization.get("state") ?? "", ...answer }).toString();
		get(callback, { agent: false }, (response) => response.resume());
	};
	await handleMcpCommand(["mcp", "auth", "remote", "--json"]);
	return { output: printed.join("\n"), signedIn: hasTokens() };
}

function hasTokens(): boolean {
	const server = { id: "remote", url: MCP_URL } as Parameters<McpOAuthStore["hasUsableTokens"]>[0];
	return McpOAuthStore.create(agentDir).hasUsableTokens(server);
}

describe("the answer to a browser sign-in (volt mcp auth)", () => {
	it.each([
		{ announced: true, iss: ISSUER },
		{ announced: false, iss: ISSUER },
		{ announced: false, iss: undefined },
	])("signs in when the server that answers is the one asked: %o", async ({ announced, iss }) => {
		const world = stubAuthorizationServer(announced);
		const { signedIn } = await signIn({ code: "code", ...(iss ? { iss } : {}) });
		expect(signedIn).toBe(true);
		expect(world.redeemed).toEqual(["code"]);
	});

	it.each([
		{ announced: true, iss: "https://other.example" },
		{ announced: true, iss: undefined },
		{ announced: false, iss: "https://other.example" },
	])("redeems no code when another server answers, or none is named: %o", async ({ announced, iss }) => {
		const world = stubAuthorizationServer(announced);
		const { signedIn, output } = await signIn({ code: "code", ...(iss ? { iss } : {}) });
		expect(signedIn).toBe(false);
		expect(world.redeemed).toEqual([]);
		expect(output).toMatch(/issuer/i);
	});

	it("signs in with an authorization server whose issuer adds a trailing slash to the URL it is listed under", async () => {
		const world = stubAuthorizationServer(true, `${ISSUER}/`);
		expect((await signIn({ code: "code", iss: `${ISSUER}/` })).signedIn).toBe(true);
		expect(world.redeemed).toEqual(["code"]);
	});

	it("asks no authorization server for a sign-in whose metadata names another issuer", async () => {
		stubAuthorizationServer(true, "https://other.example");
		const { signedIn, output } = await signIn({ code: "code", iss: "https://other.example" });
		expect(signedIn).toBe(false);
		expect(output).toContain('expected "https://auth.example", received "https://other.example"');
	});

	it("redeems no code when the state is not the one it sent", async () => {
		const world = stubAuthorizationServer(true);
		const { signedIn, output } = await signIn({ code: "code", iss: ISSUER, state: "other" });
		expect(signedIn).toBe(false);
		expect(world.redeemed).toEqual([]);
		expect(output).toContain("state mismatch");
	});

	it("shows why the server refused, but not what another server says", async () => {
		stubAuthorizationServer(true);
		expect((await signIn({ error: "access_denied", iss: ISSUER })).output).toContain("access_denied");
		printed = [];
		const { output } = await signIn({ error: "visit_evil_example", iss: "https://other.example" });
		expect(output).toMatch(/issuer/i);
		expect(output).not.toContain("visit_evil_example");
	});
});
