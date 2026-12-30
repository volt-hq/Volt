import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

// Use the actual source adapter with an in-memory broker. The stub handles
// every URL, so no test depends on deployment DNS, credentials or a live relay.
const adapter = readFileSync(new URL("../src/broker.mjs", import.meta.url), "utf8");
function run(input, response) {
	const source = `globalThis.fetch = async (url, init) => {
		const fixture = ${JSON.stringify(response ?? null)};
		if (!fixture || url !== fixture.url || init.method !== "POST" || init.redirect !== "error" || init.headers.Authorization !== fixture.auth) throw new Error("unexpected broker request");
		return new Response(fixture.body ? JSON.stringify(fixture.body) : null, { status: fixture.status, headers: {"content-type":"application/json",...fixture.headers} });
	};\n${adapter}`;
	const result = spawnSync(process.execPath, ["--conditions=volt-source", "--input-type=module", "--eval", source], {
		cwd: new URL("../../coding-agent/", import.meta.url),
		input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 15_000,
	});
	if (result.error) throw result.error;
	assert.equal(result.stderr.includes("Error:"), false, result.stderr);
	return result.status === 0 ? JSON.parse(result.stdout) : undefined;
}

const hostNodeId = "a".repeat(64);
const appNodeId = "b".repeat(64);
const claimId = "c".repeat(24);
const serviceUrl = "http://127.0.0.1:8085";
const urls = ["http://127.0.0.1:3340"];
const candidate = { schemaVersion: 1, hostNodeId, serviceUrl, relayUrls: urls, claimSecret: `vpc_${"s".repeat(43)}`, bootstrapRefreshToken: `vrr_${"r".repeat(43)}` };
const expiresAt = new Date(Date.now()+300_000).toISOString();
const token = { accessToken: "aaaaaa.bbbbbb.cccccc", accessTokenExpiresAt: expiresAt, tokenType: "Bearer" };

test("relay configuration pins saved authorities and rejects mismatches before I/O", () => {
	assert.deepEqual(run({ operation: "config", urls }), { inUse: "local development", urls, service: serviceUrl });
	assert.equal(run({operation:"config",testflight:true}).inUse, "testflight");
	assert.equal(run({operation:"config"}).inUse, "production");
	assert.equal(run({operation:"config",claim:candidate,urls:["https://other.invalid"]}), undefined);
	assert.equal(run({operation:"config",claim:{...candidate,serviceUrl:"https://other.invalid"}}), undefined);
	for (const origin of ["http://other.invalid", "https://user@other.invalid", "https://other.invalid/token"]) {
		assert.equal(run({operation:"config",urls:[origin]}), undefined);
	}
});

test("claim, pending exchange, installation, refresh denial and durable revocations use the pinned broker", () => {
	const {claim} = run({operation:"create",claim:candidate},{url:`${serviceUrl}/v1/pairing-claims`,status:201,body:{claimId,expiresAt}});
	assert.equal(claim.claimId,claimId);
	const exchange = {operation:"exchange",claim,attempt:1};
	const fixture = {url:`${serviceUrl}/v1/pairing-claims/${claimId}/exchange`,auth:`Bearer ${claim.claimSecret}`};
	assert.equal(run(exchange,{...fixture,status:202,body:{status:"pending",retryAfterSeconds:2}}).status,"pending");
	const body = { hostNodeId, appNodeId, endpointId:"h".repeat(24), grantId:"g".repeat(24), appEndpointId:"p".repeat(24), credential:token };
	const wrongHost = run(exchange,{...fixture,status:200,body:{...body,hostNodeId:appNodeId}});
	assert.equal(wrongHost.status, "failed");
	assert.equal(wrongHost.credential, undefined);
	assert.equal(wrongHost.endpoint, undefined);
	assert.ok(wrongHost.retry >= 1_000);
	const { credential,endpoint } = run(exchange,{...fixture,status:200,body});
	assert.equal(endpoint.nodeId,appNodeId);
	assert.equal(credential.refreshToken,candidate.bootstrapRefreshToken);
	const auth=`Bearer ${credential.refreshToken}`;
	const refresh = {operation:"refresh",credential};
	const url=`${serviceUrl}/v1/tokens/refresh`;
	assert.equal(run(refresh,{url,auth,status:200,body:token}).credential.accessToken,token.accessToken);
	assert.equal(run(refresh,{url,auth,status:401,body:{error:"refresh_token_invalid"}}).status,"denied");
	const failure = run({...refresh, failureCount: 5}, {url, auth, status: 503});
	assert.equal(failure.status, "failed");
	assert.ok(failure.retry > wrongHost.retry);
	assert.deepEqual(run(refresh,{url,auth,status:402,body:{error:"subscription_inactive"},headers:{"retry-after":"10"}}),{status:"subscription_inactive",retry:10000});
	assert.equal(run({operation:"remove",credential,endpoint},{url:`${serviceUrl}/v1/grant/endpoints/revoke`,auth,status:204}).status,"removed");
	const mismatched = { ...credential, serviceUrl: "https://other.invalid" };
	assert.equal(run({ operation: "remove", credential: mismatched, endpoint }, {
		url: `${mismatched.serviceUrl}/v1/grant/endpoints/revoke`, auth, status: 204,
	}), undefined);
	assert.equal(run({ operation: "revoke", revocation: mismatched }, {
		url: `${mismatched.serviceUrl}/v1/grant/revoke`, auth, status: 204,
	}), undefined);
	assert.equal(run({operation:"revoke",revocation:credential},{url:`${serviceUrl}/v1/grant/revoke`,auth,status:204}).status,"revoked");
});
