# Dependency security remediation — November 2026

Rechecked on 2026-11-30. The sections below are the November record as written; [Recheck 2026-11-30](#recheck-2026-11-30) has the state at that date, and [Follow-up 2026-12-01](#follow-up-2026-12-01) clears the Firebase finding it left open.

## Baseline

Captured 2026-11-03T18:28:07.907Z from [GitHub Dependabot](https://github.com/volt-hq/Volt/security/dependabot): **115 open alerts**, **57 distinct advisories**. Severity: 1 critical, 52 high, 48 medium, 14 low.

Package presence is not proof of exploitability. This table preserves the before-state; changes to default-branch alert status are checked after merge, not inferred from local edits.

| Package | Manifest | Reported version | Open baseline alerts |
| --- | --- | --- | --- |
| @fastify/busboy | `packages/coding-agent/examples/remote/firebase-push-relay/functions/package-lock.json` | 3.2.0 | [#168](https://github.com/volt-hq/Volt/security/dependabot/168), [#165](https://github.com/volt-hq/Volt/security/dependabot/165), [#164](https://github.com/volt-hq/Volt/security/dependabot/164) |
| @grpc/grpc-js | `packages/coding-agent/examples/remote/firebase-push-relay/functions/package-lock.json` | 1.14.4 | [#162](https://github.com/volt-hq/Volt/security/dependabot/162), [#161](https://github.com/volt-hq/Volt/security/dependabot/161) |
| @hono/node-server | `package-lock.json` | 1.19.17 | [#233](https://github.com/volt-hq/Volt/security/dependabot/233) |
| @modelcontextprotocol/sdk | `package-lock.json` | 1.31.0 | [#185](https://github.com/volt-hq/Volt/security/dependabot/185), [#182](https://github.com/volt-hq/Volt/security/dependabot/182), [#180](https://github.com/volt-hq/Volt/security/dependabot/180), [#179](https://github.com/volt-hq/Volt/security/dependabot/179) |
| @modelcontextprotocol/sdk | `packages/coding-agent/package.json` | 1.31.0 | [#189](https://github.com/volt-hq/Volt/security/dependabot/189), [#188](https://github.com/volt-hq/Volt/security/dependabot/188), [#187](https://github.com/volt-hq/Volt/security/dependabot/187), [#186](https://github.com/volt-hq/Volt/security/dependabot/186) |
| body-parser | `package-lock.json` | 2.3.0 | [#199](https://github.com/volt-hq/Volt/security/dependabot/199) |
| body-parser | `packages/coding-agent/examples/remote/firebase-push-relay/functions/package-lock.json` | 1.20.8 | [#212](https://github.com/volt-hq/Volt/security/dependabot/212) |
| fast-uri | `package-lock.json` | 3.1.8 | [#203](https://github.com/volt-hq/Volt/security/dependabot/203), [#202](https://github.com/volt-hq/Volt/security/dependabot/202), [#201](https://github.com/volt-hq/Volt/security/dependabot/201), [#200](https://github.com/volt-hq/Volt/security/dependabot/200) |
| github.com/go-jose/go-jose/v4 | `services/relay-credential-broker/go.mod` | = v4.1.5 | [#269](https://github.com/volt-hq/Volt/security/dependabot/269) |
| glob | `package-lock.json` | 13.0.6 | [#245](https://github.com/volt-hq/Volt/security/dependabot/245) |
| glob | `packages/coding-agent/package.json` | 13.0.6 | [#267](https://github.com/volt-hq/Volt/security/dependabot/267) |
| hono | `package-lock.json` | 4.13.7 | [#178](https://github.com/volt-hq/Volt/security/dependabot/178) |
| ip-address | `package-lock.json` | 10.7.3 | [#197](https://github.com/volt-hq/Volt/security/dependabot/197) |
| minimatch | `package-lock.json` | 10.2.5 | [#246](https://github.com/volt-hq/Volt/security/dependabot/246) |
| minimatch | `packages/coding-agent/package.json` | 10.2.5 | [#268](https://github.com/volt-hq/Volt/security/dependabot/268) |
| node-forge | `package-lock.json` | 1.4.0 | [#244](https://github.com/volt-hq/Volt/security/dependabot/244), [#243](https://github.com/volt-hq/Volt/security/dependabot/243), [#242](https://github.com/volt-hq/Volt/security/dependabot/242), [#241](https://github.com/volt-hq/Volt/security/dependabot/241), [#240](https://github.com/volt-hq/Volt/security/dependabot/240), [#239](https://github.com/volt-hq/Volt/security/dependabot/239), [#238](https://github.com/volt-hq/Volt/security/dependabot/238), [#237](https://github.com/volt-hq/Volt/security/dependabot/237), [#236](https://github.com/volt-hq/Volt/security/dependabot/236), [#235](https://github.com/volt-hq/Volt/security/dependabot/235), [#234](https://github.com/volt-hq/Volt/security/dependabot/234), [#159](https://github.com/volt-hq/Volt/security/dependabot/159) |
| node-forge | `packages/coding-agent/examples/extensions/gondolin/package-lock.json` | 1.4.0 | [#260](https://github.com/volt-hq/Volt/security/dependabot/260), [#259](https://github.com/volt-hq/Volt/security/dependabot/259), [#258](https://github.com/volt-hq/Volt/security/dependabot/258), [#257](https://github.com/volt-hq/Volt/security/dependabot/257), [#256](https://github.com/volt-hq/Volt/security/dependabot/256), [#255](https://github.com/volt-hq/Volt/security/dependabot/255), [#254](https://github.com/volt-hq/Volt/security/dependabot/254), [#253](https://github.com/volt-hq/Volt/security/dependabot/253), [#252](https://github.com/volt-hq/Volt/security/dependabot/252), [#251](https://github.com/volt-hq/Volt/security/dependabot/251), [#250](https://github.com/volt-hq/Volt/security/dependabot/250), [#160](https://github.com/volt-hq/Volt/security/dependabot/160) |
| postcss-selector-parser | `site/package-lock.json` | 6.1.4 | [#223](https://github.com/volt-hq/Volt/security/dependabot/223) |
| proxy-addr | `packages/coding-agent/examples/remote/firebase-push-relay/functions/package-lock.json` | 2.0.7 | [#169](https://github.com/volt-hq/Volt/security/dependabot/169) |
| qs | `package-lock.json` | 6.16.0 | [#224](https://github.com/volt-hq/Volt/security/dependabot/224) |
| qs | `packages/coding-agent/examples/remote/firebase-push-relay/functions/package-lock.json` | 6.16.0 | [#261](https://github.com/volt-hq/Volt/security/dependabot/261) |
| sharp | `site/package-lock.json` | 0.35.4 | [#175](https://github.com/volt-hq/Volt/security/dependabot/175) |
| source-map-js | `site/package-lock.json` | 1.2.1 | [#174](https://github.com/volt-hq/Volt/security/dependabot/174) |
| undici | `package-lock.json` | 6.28.1 | [#230](https://github.com/volt-hq/Volt/security/dependabot/230), [#228](https://github.com/volt-hq/Volt/security/dependabot/228), [#226](https://github.com/volt-hq/Volt/security/dependabot/226), [#207](https://github.com/volt-hq/Volt/security/dependabot/207), [#205](https://github.com/volt-hq/Volt/security/dependabot/205) |
| undici | `package-lock.json` | 8.10.2 | [#232](https://github.com/volt-hq/Volt/security/dependabot/232), [#231](https://github.com/volt-hq/Volt/security/dependabot/231), [#229](https://github.com/volt-hq/Volt/security/dependabot/229), [#227](https://github.com/volt-hq/Volt/security/dependabot/227), [#225](https://github.com/volt-hq/Volt/security/dependabot/225), [#208](https://github.com/volt-hq/Volt/security/dependabot/208), [#206](https://github.com/volt-hq/Volt/security/dependabot/206), [#204](https://github.com/volt-hq/Volt/security/dependabot/204) |
| undici | `packages/coding-agent/examples/extensions/gondolin/package-lock.json` | 6.29.0 | [#249](https://github.com/volt-hq/Volt/security/dependabot/249), [#248](https://github.com/volt-hq/Volt/security/dependabot/248), [#247](https://github.com/volt-hq/Volt/security/dependabot/247), [#210](https://github.com/volt-hq/Volt/security/dependabot/210), [#209](https://github.com/volt-hq/Volt/security/dependabot/209) |
| undici | `packages/coding-agent/package.json` | 8.10.2 | [#266](https://github.com/volt-hq/Volt/security/dependabot/266), [#265](https://github.com/volt-hq/Volt/security/dependabot/265), [#264](https://github.com/volt-hq/Volt/security/dependabot/264), [#263](https://github.com/volt-hq/Volt/security/dependabot/263), [#262](https://github.com/volt-hq/Volt/security/dependabot/262), [#215](https://github.com/volt-hq/Volt/security/dependabot/215), [#214](https://github.com/volt-hq/Volt/security/dependabot/214), [#213](https://github.com/volt-hq/Volt/security/dependabot/213) |
| undici | `site/package-lock.json` | 7.29.0 | [#278](https://github.com/volt-hq/Volt/security/dependabot/278), [#276](https://github.com/volt-hq/Volt/security/dependabot/276), [#274](https://github.com/volt-hq/Volt/security/dependabot/274), [#272](https://github.com/volt-hq/Volt/security/dependabot/272), [#221](https://github.com/volt-hq/Volt/security/dependabot/221), [#152](https://github.com/volt-hq/Volt/security/dependabot/152), [#151](https://github.com/volt-hq/Volt/security/dependabot/151), [#148](https://github.com/volt-hq/Volt/security/dependabot/148), [#147](https://github.com/volt-hq/Volt/security/dependabot/147), [#146](https://github.com/volt-hq/Volt/security/dependabot/146), [#145](https://github.com/volt-hq/Volt/security/dependabot/145) |
| undici | `site/package-lock.json` | 8.11.2 | [#279](https://github.com/volt-hq/Volt/security/dependabot/279), [#277](https://github.com/volt-hq/Volt/security/dependabot/277), [#275](https://github.com/volt-hq/Volt/security/dependabot/275), [#273](https://github.com/volt-hq/Volt/security/dependabot/273), [#271](https://github.com/volt-hq/Volt/security/dependabot/271), [#222](https://github.com/volt-hq/Volt/security/dependabot/222), [#220](https://github.com/volt-hq/Volt/security/dependabot/220), [#218](https://github.com/volt-hq/Volt/security/dependabot/218) |
| vite | `package-lock.json` | 7.3.6 | [#194](https://github.com/volt-hq/Volt/security/dependabot/194), [#193](https://github.com/volt-hq/Volt/security/dependabot/193), [#184](https://github.com/volt-hq/Volt/security/dependabot/184), [#183](https://github.com/volt-hq/Volt/security/dependabot/183), [#181](https://github.com/volt-hq/Volt/security/dependabot/181) |
| vite | `site/package-lock.json` | 8.1.3 | [#196](https://github.com/volt-hq/Volt/security/dependabot/196), [#195](https://github.com/volt-hq/Volt/security/dependabot/195), [#192](https://github.com/volt-hq/Volt/security/dependabot/192), [#191](https://github.com/volt-hq/Volt/security/dependabot/191), [#190](https://github.com/volt-hq/Volt/security/dependabot/190) |
| zod | `package-lock.json` | 3.25.76 | [#198](https://github.com/volt-hq/Volt/security/dependabot/198) |
| zod | `packages/coding-agent/examples/extensions/sandbox/package-lock.json` | 3.25.76 | [#211](https://github.com/volt-hq/Volt/security/dependabot/211) |
| zod | `site/package-lock.json` | 4.6.5 | [#216](https://github.com/volt-hq/Volt/security/dependabot/216) |

## Local resolution and advisory mapping

These are aggregate versions across the audited locks (including the shipped shrinkwrap); some patched copies already existed before this work. The baseline table above identifies affected manifests and alert numbers. Except for retained Zod v3 and the Forge metadata discrepancy described below, the targeted versions are no longer reported by the corresponding local npm audits. This is not a claim that GitHub has closed alerts or that deployed services have changed.

| Package | Previous locked versions | Current locked versions | Baseline advisory IDs |
| --- | --- | --- | --- |
| `@fastify/busboy` | 3.2.0 | 3.2.2 | [GHSA-gxm5-99cw-xjw9](https://github.com/advisories/GHSA-gxm5-99cw-xjw9), [GHSA-x8mw-p69m-v3mx](https://github.com/advisories/GHSA-x8mw-p69m-v3mx), [GHSA-xjh9-v7x6-24jw](https://github.com/advisories/GHSA-xjh9-v7x6-24jw) |
| `@grpc/grpc-js` | 1.14.4 | 1.14.5 | [GHSA-f596-whhp-79r4](https://github.com/advisories/GHSA-f596-whhp-79r4), [GHSA-m9gg-hp2v-232j](https://github.com/advisories/GHSA-m9gg-hp2v-232j) |
| `@hono/node-server` | 1.19.17 | 2.1.3 | [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f) |
| `@modelcontextprotocol/sdk` | 1.31.0 | 1.32.2 | [GHSA-22jm-h49p-29qw](https://github.com/advisories/GHSA-22jm-h49p-29qw), [GHSA-46jr-4wx8-v453](https://github.com/advisories/GHSA-46jr-4wx8-v453), [GHSA-6prh-2h8m-c8cw](https://github.com/advisories/GHSA-6prh-2h8m-c8cw), [GHSA-rvq5-wwqv-78pq](https://github.com/advisories/GHSA-rvq5-wwqv-78pq) |
| `body-parser` | 1.20.8, 2.3.0 | 1.20.9, 2.4.0 | [GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828) |
| `fast-uri` | 3.1.8 | 3.1.9 | [GHSA-333x-w4r6-6crp](https://github.com/advisories/GHSA-333x-w4r6-6crp), [GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg), [GHSA-wjr9-j795-jxcr](https://github.com/advisories/GHSA-wjr9-j795-jxcr), [GHSA-xhq7-xmqj-769h](https://github.com/advisories/GHSA-xhq7-xmqj-769h) |
| `github.com/go-jose/go-jose/v4` | v4.1.5 | v4.1.6 | [GHSA-mgcc-cww5-fp2q](https://github.com/advisories/GHSA-mgcc-cww5-fp2q) |
| `glob` | 13.0.6 | 14.0.3 | [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) |
| `hono` | 4.13.7 | 4.13.11 | [GHSA-5r4p-p66f-jhc7](https://github.com/advisories/GHSA-5r4p-p66f-jhc7) |
| `ip-address` | 10.7.3 | 10.7.4 | [GHSA-rxp7-6hxx-x8q5](https://github.com/advisories/GHSA-rxp7-6hxx-x8q5) |
| `minimatch` | 10.2.5 | 11.0.4 | [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) |
| `node-forge` | 1.4.0 | 1.4.2 | [GHSA-4487-j8r4-4g2f](https://github.com/advisories/GHSA-4487-j8r4-4g2f), [GHSA-4642-5mcj-2rqw](https://github.com/advisories/GHSA-4642-5mcj-2rqw), [GHSA-525v-9gp9-w22h](https://github.com/advisories/GHSA-525v-9gp9-w22h), [GHSA-5cwg-6vw7-rj6p](https://github.com/advisories/GHSA-5cwg-6vw7-rj6p), [GHSA-5x38-2vff-x55p](https://github.com/advisories/GHSA-5x38-2vff-x55p), [GHSA-6wvx-3r32-xmcg](https://github.com/advisories/GHSA-6wvx-3r32-xmcg), [GHSA-7wch-p9px-956x](https://github.com/advisories/GHSA-7wch-p9px-956x), [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv), [GHSA-8hrf-8g6f-7xwp](https://github.com/advisories/GHSA-8hrf-8g6f-7xwp), [GHSA-h6cr-wjv9-3cpp](https://github.com/advisories/GHSA-h6cr-wjv9-3cpp), [GHSA-hqq3-7jhf-c5jx](https://github.com/advisories/GHSA-hqq3-7jhf-c5jx), [GHSA-jc66-7q78-782g](https://github.com/advisories/GHSA-jc66-7q78-782g) |
| `postcss-selector-parser` | 6.1.4 | 6.1.5 | [GHSA-rj75-hqrm-r3gf](https://github.com/advisories/GHSA-rj75-hqrm-r3gf) |
| `proxy-addr` | 2.0.7, 2.0.8 | 2.0.8 | [GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h) |
| `qs` | 6.16.0 | 6.16.1 | [GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw) |
| `sharp` | 0.35.4, 0.35.5 | 0.35.5 | [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) |
| `source-map-js` | 1.2.1, 1.2.2 | 1.2.2 | [GHSA-68fv-2mgg-jv7q](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) |
| `undici` | 6.28.1, 6.29.0, 7.29.0, 8.10.2, 8.11.2 | 6.29.1, 7.30.1, 8.12.3 | [GHSA-2gqq-gqf2-x968](https://github.com/advisories/GHSA-2gqq-gqf2-x968), [GHSA-2jfj-6hjv-fm6j](https://github.com/advisories/GHSA-2jfj-6hjv-fm6j), [GHSA-2m5v-pch6-74hx](https://github.com/advisories/GHSA-2m5v-pch6-74hx), [GHSA-4qv8-2p9j-2685](https://github.com/advisories/GHSA-4qv8-2p9j-2685), [GHSA-4w7w-5xrc-9h26](https://github.com/advisories/GHSA-4w7w-5xrc-9h26), [GHSA-55wc-3pg8-jfw6](https://github.com/advisories/GHSA-55wc-3pg8-jfw6), [GHSA-8436-99hf-9mmv](https://github.com/advisories/GHSA-8436-99hf-9mmv), [GHSA-9fm3-97px-rjf6](https://github.com/advisories/GHSA-9fm3-97px-rjf6), [GHSA-f72v-6w45-q472](https://github.com/advisories/GHSA-f72v-6w45-q472), [GHSA-pmjh-fq2x-6v4x](https://github.com/advisories/GHSA-pmjh-fq2x-6v4x), [GHSA-qrxm-fqhp-jwvm](https://github.com/advisories/GHSA-qrxm-fqhp-jwvm), [GHSA-r53p-7pc4-xj5r](https://github.com/advisories/GHSA-r53p-7pc4-xj5r), [GHSA-w293-vg96-wgc3](https://github.com/advisories/GHSA-w293-vg96-wgc3), [GHSA-xjj6-f33q-929c](https://github.com/advisories/GHSA-xjj6-f33q-929c) |
| `vite` | 7.3.6, 8.1.3 | 7.3.7, 8.1.6 | [GHSA-587h-7wmj-h5pm](https://github.com/advisories/GHSA-587h-7wmj-h5pm), [GHSA-698v-4r3x-3vcv](https://github.com/advisories/GHSA-698v-4r3x-3vcv), [GHSA-9jrq-w75r-8gcw](https://github.com/advisories/GHSA-9jrq-w75r-8gcw), [GHSA-r825-w8mm-5pxw](https://github.com/advisories/GHSA-r825-w8mm-5pxw), [GHSA-rq7h-c2jc-7f22](https://github.com/advisories/GHSA-rq7h-c2jc-7f22) |
| `zod` | 3.25.76, 4.6.5 | 3.25.76, 4.6.6 | [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |

## Execution status

The approved dependency patches and recurring audits are implemented and locally verified. Known findings remain visible; no deployments, publication, repository-setting changes or alert dismissals were performed.

### Firebase push relay

The generated functions lockfile changes exactly five package entries: `proxy-addr` 2.0.8, `body-parser` 1.20.9, `@fastify/busboy` 3.2.2, `@grpc/grpc-js` 1.14.5 and `qs` 6.16.1. Firebase direct pins and the package set are unchanged; none of these updates adds an install script. These resolutions address baseline alerts #164, #165, #168, #169, #161, #162, #212 and #261 locally, pending post-merge GitHub reconciliation and separate deployment.

From `packages/coding-agent/examples/remote/firebase-push-relay/functions`:

- `npm ci --ignore-scripts --no-audit --no-fund`: passed.
- `npm run check`: passed.
- `node --test core.test.js index.test.js registration.test.js relay-auth.test.js`: **68 passed** using synthetic fixtures.

Validation ran on Windows with Node 24.20.0/npm 11.17.0. npm warned that the functions manifest declares Node 22; deployed-Node-22 validation remains an explicit environment limitation. No Firebase service was contacted by the tests.

### Relay credential broker

`go.mod` now selects `github.com/go-jose/go-jose/v4 v4.1.6` for alert #269; `go get` added only that release's two checksums to `go.sum`. Historical v4.1.5 checksums are not selected dependencies. No other module version or application source changed.

- Go 1.27.0 `go mod verify`: passed.
- `go test -p 2 ./internal/httpapi ./internal/credential ./internal/broker`: passed on Ubuntu 22.04 WSL with Go 1.27.0.
- `go vet -p 2 ./internal/httpapi ./internal/credential ./internal/broker`: passed on Linux; the same package vet also passed on Windows.
- PostgreSQL integration cases were skipped because `VOLT_TEST_DATABASE_URL` was unset; no live database or cloud services were used.
- The initial Windows test run failed only `TestLoadOrCreateSignerPersistsPrivateSeed` on POSIX mode expectations (`0666` versus `0600`). The unchanged test passed on Linux; unrelated platform behavior was not modified.

### Gondolin dependency copies

Both root and standalone example locks retain Gondolin 0.12.0 and now select `node-forge` 1.4.2 and Undici 6.29.1. Only those two entries changed in each graph. The standalone manifest/lock were resolved and installed outside the workspace; root script-free installation and isolated `npm ci --ignore-scripts` passed. No install scripts or VM were run. Gondolin's pre-existing Node >=23.6 requirement is example-specific, not a new product runtime requirement.

Bounded local checks passed against both installed copies: RSA signatures accepted the original message and rejected a changed message; a generated self-signed certificate round-tripped and verified; Undici fetched a loopback HTTPS response with an explicit test CA and rejected that certificate without the CA. A locally signed malformed nested DigestAlgorithm was rejected, with a valid DER encoding as the positive control.

The isolated npm audit reported zero advisories on 2026-11-03. However, [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv) still says affected `<=1.4.0` and patched versions “None.” [Upstream PR #1152](https://github.com/digitalbazaar/forge/pull/1152) describes the nested-element fix but is closed **without merge**. The scanner result and bounded rejection test are evidence for the installed release, not proof of comprehensive cryptographic safety or proof that that PR shipped. Keep this metadata discrepancy in the maintainer's post-merge reconciliation; do not dismiss alerts solely because the version increased.

### iOS compatibility rationale for the current relay changes

Baseline build 15 (version 1.0.0), app commit `13f418eaf8cc519b704a4e782211c1ed138f867b`, and Iroh `1.1.1-volt.2` remain unchanged. The relay/broker changes select patched dependencies only: no protocol fields, variants, JWT issuer/audience, managed origin pairs, pairing/refresh authorization outcomes or push payloads changed. The existing Firebase contract tests and broker signer interoperability vector passed. A PR touching these app-facing directories still requires a current-diff `ios-compat-checked` decision under the repository workflow; this note does not apply labels or substitute for deployment validation.

### Runtime, MCP, matching and shipped dependencies

The root graph and regenerated coding-agent shrinkwrap select MCP SDK 1.32.2, Undici 8.12.3, fast-uri 3.1.9, body-parser 2.4.0, qs 6.16.1, ip-address 10.7.4, Hono 4.13.11 and its Node adapter 2.1.3. Parent-scoped overrides give MCP and Mistral Zod 4.6.6; Jimp and the sandbox retain their supported v3 dependency rather than being forced across a major version. Glob 14.0.3, minimatch 11.0.4 and root Vite 7.3.7 address the matching/development-tool findings.

Recorded targeted Vitest results from the completed dependency phase: **212 matching tests passed**, **98 runtime tests passed with one Windows skip**, and **11 Mistral tests passed**. Tests used the installed Vitest CLI from the affected package roots, not the full suite or paid provider APIs.

The new `packages/coding-agent/test/mcp-transport-redirects.test.ts` adds **12 passing** real-SDK loopback regressions. HTTP POST, SSE GET and SSE POST reject cross-origin 307/308 redirects without forwarding custom credentials or bodies; same-origin redirects remain functional. Reproduction from `packages/coding-agent`: `node ../../node_modules/vitest/dist/cli.js --run test/mcp-transport-redirects.test.ts`.

`node scripts/generate-coding-agent-shrinkwrap.mjs` generated the shipped lock, and its `--check` verification passed: **281 packages, including 11 platform entries**. Changed dependency engines remain compatible with Node >=22.19; no new lifecycle scripts or global cross-major override was introduced. `.npmrc` retains `save-exact=true`, `min-release-age=2` and only the existing Iroh exception. The approved minimatch 11.0.4 age exception was one-time during resolution, not a persistent policy change.

### Site graph

Astro 7.3.5, Starlight 0.41.3 and Wrangler 4.142.0 remain unchanged. The site lock now uses Vite 8.1.6 with its matching Rolldown 1.1.5 platform packages, postcss-selector-parser 6.1.5, source-map-js 1.2.2, Zod 4.6.6, Undici 7.30.1 and Unifont's Undici 8.12.3. Miniflare-scoped overrides select Undici 7.30.1 and Sharp 0.35.5; the old nested Sharp 0.35.4 subtree is removed, with equivalent patched platform entries retained in the hoisted graph.

Clean `npm ci --ignore-scripts --no-audit --no-fund` and bounded local smoke checks passed: Sharp resized a generated PNG, actual Miniflare dependency resolution selected the patched copies, Astro served a loopback development page, and a local Wrangler/Miniflare worker returned its expected response. No deployment, production site build or postbuild spacing test was performed; these checks do not establish production-layout correctness.

## Recurring audit coverage and final verification

`.github/workflows/npm-audit.yml` runs daily at 07:37 UTC and manually. Eight independent npm jobs cover root workspaces, site, Firebase functions, Gondolin, sandbox, with-deps, custom-provider-anthropic and the shipped shrinkwrap. Standalone graphs receive isolated manifest/lock snapshots so npm cannot silently substitute the root workspace graph. The root retains workspace context. Development dependencies are included; moderate-or-higher npm findings fail normally. There is no Zod allowlist or new required pull-request gate.

The independent signature job still performs a script-free install and production registry-signature verification. Its workflow/failure behavior was checked offline; a live `npm audit signatures` run was not repeated here. Jobs have read-only repository permissions, pinned action SHAs, bounded timeouts and `always()` report uploads retained for 14 days. GitHub Actions execution remains a post-push validation step.

The broker job inventories `go list -mod=readonly -m -json all`, includes the actual Go standard library, and queries every selected version using govulncheck 1.9.0. It does not require Go files at the module root or limit coverage to imported packages. Query JSON alone is not a gate: the wrapper validates the pinned protocol, checks OSV version ranges independently, ignores explicitly withdrawn records, and exits **0 clean / 1 advisories / 2 tool or report error**. The scanner's mixed matching/out-of-range query behavior is covered by a real local-database contract test.

Commands and results:

- `node --test scripts/audit-dependencies.test.mjs scripts/audit-go-dependencies.test.mjs`: **55 passed**.
- With Go 1.27 and govulncheck 1.9.0 on `PATH`, `node --test scripts/audit-go-dependencies.integration.test.mjs`: **4 passed**, using only temporary local OSV fixtures and a module with no Go source files.
- `node scripts/audit-dependencies.mjs --output <report-directory>`: all eight graphs completed; findings are listed below, not suppressed.
- `node scripts/audit-go-dependencies.mjs --output <report-directory>` with Go 1.27.0: completed at **2026-11-03T20:47:12.366Z**, **212 entries** (211 selected dependencies plus stdlib), **18 distinct advisories / 23 module-advisory pairs**, exit **1**, not a scanner failure.
- `npm run check`: **passed**, including shrinkwrap/protocol validation, 151 release-security/tooling tests (including the 55 audit tests), TypeScript checks and browser smoke. Existing informational TUI lint diagnostics remain; no formatter fixes were applied.
- Dependency/baseline hash checks and `git diff --check`: passed. The audit correction did not change dependency locks, Iroh, iOS baseline, `.npmrc` or lifecycle policy.

### Final npm results — 2026-11-03

These are **affected-package counts**, including propagation to parents, not distinct advisory counts or counts to sum across overlapping graphs.

| Graph | Final result | Residual advisory |
| --- | --- | --- |
| Root workspaces | 10 high | Zod v3 propagation |
| Shipped shrinkwrap | 9 high | Zod v3 propagation through Jimp |
| Sandbox standalone | 2 high | Zod v3 propagation |
| Firebase functions | 9 moderate | UUID propagation through Firebase/Google dependencies |
| Site | 0 | None reported |
| Gondolin standalone | 0 | Forge metadata discrepancy still requires reconciliation |
| With-deps standalone | 0 | None reported |
| Custom-provider-anthropic standalone | 0 | None reported |

### Newly exposed Go findings

The full inventory intentionally includes unimported dependencies and does not filter by platform or call reachability. These are selected-module findings, not proof that the broker exercises each affected function. The standard-library results describe the locally installed **Go 1.27.0**, not an inspected deployment. CI's `1.27.x` selection may resolve a newer patch and produce different standard-library results.

| Selected module | Advisory IDs | Database fixed boundary |
| --- | --- | --- |
| `github.com/yuin/goldmark v1.4.13` | [GO-2026-5320](https://pkg.go.dev/vuln/GO-2026-5320) | v1.7.17 |
| `golang.org/x/crypto v0.57.0` | [GO-2026-5932](https://pkg.go.dev/vuln/GO-2026-5932), unmaintained OpenPGP package | v0.58.1-0.20261009181718-2f1f834330b2 |
| `stdlib v1.27.0` | [GO-2026-6599](https://pkg.go.dev/vuln/GO-2026-6599), [GO-2026-6600](https://pkg.go.dev/vuln/GO-2026-6600), [GO-2026-6604](https://pkg.go.dev/vuln/GO-2026-6604), [GO-2026-6605](https://pkg.go.dev/vuln/GO-2026-6605), [GO-2026-6607](https://pkg.go.dev/vuln/GO-2026-6607), [GO-2026-6608](https://pkg.go.dev/vuln/GO-2026-6608), [GO-2026-6609](https://pkg.go.dev/vuln/GO-2026-6609), [GO-2026-6613](https://pkg.go.dev/vuln/GO-2026-6613) | Go 1.27.2 on the current minor line |
| `stdlib v1.27.0` and `golang.org/x/net v0.59.0` | [GO-2026-6603](https://pkg.go.dev/vuln/GO-2026-6603), [GO-2026-6610](https://pkg.go.dev/vuln/GO-2026-6610), [GO-2026-6611](https://pkg.go.dev/vuln/GO-2026-6611), [GO-2026-6612](https://pkg.go.dev/vuln/GO-2026-6612), [GO-2026-6617](https://pkg.go.dev/vuln/GO-2026-6617) | Go 1.27.2 / x/net v0.60.0 |
| `stdlib v1.27.0` | [GO-2026-6809](https://pkg.go.dev/vuln/GO-2026-6809) | Go 1.27.3 on the current minor line |
| `golang.org/x/net v0.59.0` | [GO-2026-6860](https://pkg.go.dev/vuln/GO-2026-6860), [GO-2026-6866](https://pkg.go.dev/vuln/GO-2026-6866) | v0.62.0 |

The patched go-jose v4.1.6 did not appear among the matching findings. The additional module/toolchain updates above were **not performed**: they require a separately approved scope and focused broker verification. Fixed boundaries are scanner metadata, not a validated upgrade recommendation.

### Evidence retained locally

The execution evidence directory is `C:/Users/Jordan/AppData/Local/Temp/volt-security-execution.4t8rgZ/`: `alerts.json` preserves the GitHub baseline, `final-audit-reports/` contains eight raw npm reports and classified results, `final-go-audit/` contains the inventory, four raw query streams, stderr, commands/statuses and classified findings, and `final-root-check.txt` contains full check output. These local files are not portable repository artifacts; preserve them for review or regenerate with the commands above. No secrets or service credentials were required for the synthetic tests.

## Residual risk and maintainer handoff

**Owner: repository maintainer.** Recheck Zod/UUID upstream releases when published, or no later than **2026-12-03**. Known findings remain unsuppressed; the scheduled audit is expected to fail on affected graphs until follow-up remediation is approved and verified.

### Zod v3 — upstream-compatible remediation pending

[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) remains associated with root alert [#198](https://github.com/volt-hq/Volt/security/dependabot/198) and standalone sandbox alert [#211](https://github.com/volt-hq/Volt/security/dependabot/211). Tracked upstream: [anthropics/sandbox-runtime#778](https://github.com/anthropics/sandbox-runtime/issues/778).

Remaining paths are `@jimp/plugin-resize → zod@3.25.76`, `@jimp/types → zod@3.25.76`, and `@anthropic-ai/sandbox-runtime → zod@3.25.76`. Jimp is present in the shipped shrinkwrap; the sandbox dependency also appears in root development/example coverage and its standalone lock.

Inspection of Jimp's image resize/type schemas and sandbox configuration inputs did **not** establish overall safety or eliminate every oversized constrained-collection path. This evidence is narrower than a reachability audit. Mistral explicitly imports Zod's v4 API and its focused tests passed with the parent-scoped 4.6.6 override; that does not justify forcing Jimp or sandbox across a major API change. Prefer compatible upstream releases. Any library migration is a separate decision, not an audit suppression or downgrade to npm's suggested older Jimp release.

### Firebase UUID — separate dependency follow-up

[GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) concerns missing buffer bounds checks in UUID v3/v5/v6 APIs when a destination buffer is supplied. The functions lock retains `uuid@9.0.1`; the advisory covers versions below 11.1.1. Verified paths include:

- `@google-cloud/firestore@7.11.6 → google-gax@4.6.1 → uuid@9.0.1`.
- `@google-cloud/storage@7.21.0 → gaxios@6.7.1 → uuid@9.0.1`.
- `@google-cloud/storage → retry-request@7.0.2 → teeny-request@9.0.0 → uuid@9.0.1` (storage also depends directly on teeny-request).

This is one advisory propagated to nine npm package records, not nine independent flaws. The five approved Firebase lock updates remain intact. No cross-major UUID override, Firebase downgrade or broad Firebase/Google SDK upgrade was applied, and this work does not establish that the affected UUID API is unreachable. Review compatible parent upgrades separately and validate against the declared Node 22 runtime before deployment.

### Additional actions, not performed here

1. **Go findings:** before a broker deployment, review the 18 newly exposed advisories above and approve a focused module/toolchain follow-up. Verify selected dependencies and the toolchain used to build deployed binaries; do not assume the local Go 1.27.0 or CI's floating patch is the deployed version. Keep full-module findings visible even if a later reachability assessment narrows practical exposure.
2. **Forge reconciliation:** retain the bounded rejection-test and npm-audit evidence for 1.4.2, but reconcile [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv) with upstream/GitHub metadata. [PR #1152](https://github.com/digitalbazaar/forge/pull/1152) was closed without merge; do not claim it shipped or dismiss an alert based only on a version bump.
3. **Operational rollout:** separately release the CLI/shrinkwrap, deploy Firebase/broker/site changes, run Firebase verification on Node 22, run broker database integration cases with a test database, and perform the excluded production-site build/spacing validation. No deployed remediation is claimed by this report.
4. **iOS compatibility:** the current-diff PR still needs a compatibility decision against baseline build 15 before `ios-compat-checked` can cover these app-facing dependency changes. Protocol, Iroh binding and baseline were not changed; no labels were applied here.
5. **Repository protections:** review secret scanning/push protection and Dependabot security-update settings, and scope CodeQL separately with the maintainer. No repository settings, rulesets or permissions were changed.
6. **Post-merge verification:** run the scheduled/manual audit workflow, inspect retained npm/Go/signature artifacts, and reconcile GitHub's default-branch alerts against the 115-alert baseline. Preserve unresolved alerts and documented metadata discrepancies instead of reporting an artificial zero-alert result.

The existing `.changeset/patch-security-dependencies.md` remains the release fragment. Local audit evidence is retained; session-owned throwaway helper scripts are removed after report verification. Operational rollout and GitHub alert reconciliation remain pending.

## Recheck 2026-11-30

The recheck scheduled above, done for [#1114](https://github.com/volt-hq/Volt/issues/1114) on `57f6fecbf`. It takes the updates that clear findings without a major bump and leaves the rest visible. No deployment, publication, repository-setting change or alert dismissal was performed.

### Updates taken

| Package | Before | After | Graphs | Advisories no longer reported |
| --- | --- | --- | --- | --- |
| `@jimp/*` (six direct pins and their three shared packages) | 1.6.1 | 1.7.0 | root, shrinkwrap | [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) through Jimp |
| `zod` (MCP SDK and Mistral overrides) | 4.6.6 | 4.6.7 | root, shrinkwrap | None; follows Jimp's `^4.6.7` so one copy ships |
| `hono` | 4.13.11 | 4.13.23 | root, shrinkwrap | [GHSA-4m76-xfj5-7975](https://github.com/advisories/GHSA-4m76-xfj5-7975), [GHSA-h7mg-cq63-vhpq](https://github.com/advisories/GHSA-h7mg-cq63-vhpq), [GHSA-46wx-v44x-9hh2](https://github.com/advisories/GHSA-46wx-v44x-9hh2), [GHSA-4h7h-rv7c-7m2v](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v), [GHSA-3gg2-335m-rxc6](https://github.com/advisories/GHSA-3gg2-335m-rxc6) |
| `@hono/node-server` | 2.1.3 | 2.1.11 | root, shrinkwrap | [GHSA-jpvv-r467-5p4w](https://github.com/advisories/GHSA-jpvv-r467-5p4w), [GHSA-qv5m-9pm6-hqp3](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3) |
| `@aws-sdk/xml-builder` | 3.972.24 | 3.972.43 | root, shrinkwrap | [GHSA-474x-hrwr-fgx4](https://github.com/advisories/GHSA-474x-hrwr-fgx4); the builder no longer depends on `fast-xml-parser` |
| `fast-xml-parser` | 5.11.0, 5.11.1 | 5.12.1 | site, Firebase functions | [GHSA-474x-hrwr-fgx4](https://github.com/advisories/GHSA-474x-hrwr-fgx4) |
| `node-forge` | 1.4.2 | 1.4.4 | root, Gondolin | [GHSA-6889-vf6x-f3g5](https://github.com/advisories/GHSA-6889-vf6x-f3g5), [GHSA-w4xr-hqv8-ch44](https://github.com/advisories/GHSA-w4xr-hqv8-ch44), [GHSA-j8rw-jp99-435v](https://github.com/advisories/GHSA-j8rw-jp99-435v), [GHSA-6cv4-p8m7-4r25](https://github.com/advisories/GHSA-6cv4-p8m7-4r25) |
| `astro` | 7.3.5 | 7.4.13 | site | [GHSA-mh32-jxcr-mh9f](https://github.com/advisories/GHSA-mh32-jxcr-mh9f), [GHSA-r3h5-4585-7x3w](https://github.com/advisories/GHSA-r3h5-4585-7x3w) |

Three of these reach further than the version in the table:

- **Jimp 1.7.0 depends on Zod `^4.6.7`, not v3.** The shipped graph no longer contains Zod v3. The parent-scoped overrides stay and move to 4.6.7.
- **The root `fast-xml-parser` could not be bumped directly.** `@aws-sdk/xml-builder` 3.972.24 pinned it at exactly 5.7.3. The newer builder is in range for `@aws-sdk/core`, removes `fast-xml-parser` and five packages only it used, and moves `@smithy/types` from 4.14.2 to 4.20.0.
- **Astro 7.4.13 changes about 150 site lock entries**, including Vite 8.1.6 to 8.4.0, Rolldown 1.1.5 to 1.3.4 and Zod 4.6.6 to 4.6.7. Starlight 0.41.3 and Wrangler 4.142.0 are unchanged, and the lock still selects Undici 7.30.1 and Sharp 0.35.5 for Miniflare.

No update adds an install script. The repository `.npmrc` (`min-release-age=2`) applied to every resolution; the site, Firebase and Gondolin locks were resolved from isolated manifest and lock snapshots.

### npm results

Affected-package counts, as in the November table. "Before" is `node scripts/audit-dependencies.mjs` on the unchanged locks on 2026-11-30; it matches the [2026-11-29 scheduled run](https://github.com/volt-hq/Volt/actions/runs/46284116342).

| Graph | Before | After | Residual advisory |
| --- | --- | --- | --- |
| Root workspaces | 15 (10 high, 3 moderate, 2 low) | 2 high | Zod v3 through the sandbox runtime |
| Shipped shrinkwrap | 13 (9 high, 2 moderate, 2 low) | 0 | None reported |
| Sandbox standalone | 2 high | 2 high | Zod v3 through the sandbox runtime |
| Firebase functions | 9 (8 moderate, 1 low) | 8 moderate | UUID propagation |
| Site | 2 (1 moderate, 1 low) | 0 | None reported |
| Gondolin standalone | 1 moderate | 0 | Forge metadata discrepancy, unchanged |
| With-deps standalone | 0 | 0 | None reported |
| Custom-provider-anthropic standalone | 0 | 0 | None reported |

The scheduled audit still fails after this change: on the root, sandbox and Firebase graphs, and on the broker job.

### Verification

Run on macOS with Node 26.4.0 and npm 11.17.0.

- `node scripts/generate-coding-agent-shrinkwrap.mjs`, then `--check`: passed, **274 packages, including 11 platform entries** (282 before).
- From `packages/coding-agent`, the image, QR and MCP tests (`image-processing`, `image-resize-callers`, `prompt-image-attachments`, `remote-control-center`, `tool-call-row`, `code-mode/images`, `code-mode/render`, `code-mode/render-resize`, `mcp`, `mcp-auth-requests`, `mcp-transport-redirects`): **219 passed**.
- From `packages/ai`, the four Mistral and six Bedrock test files: **52 passed, 1 skipped** (the Bedrock case that needs credentials).
- Firebase functions: `npm ci --ignore-scripts`, `npm run check` and the **68** function tests passed. The manifest declares Node 22, so Node 22 validation is still outstanding.
- Gondolin: an isolated `npm ci --ignore-scripts` passed. Against the installed `node-forge` 1.4.4, an RSA signature verified for the original message and failed for a changed one, and a self-signed certificate round-tripped. No VM was run.
- Site: `npm ci --ignore-scripts` and `npm run build` passed, **39 pages**, with the six post-build spacing tests. This is the production build the November work skipped. Nothing was deployed.
- `npm run check`: passed.

### What remains

Recheck these when upstream releases appear, or no later than **2026-12-30**.

- **Zod v3 through `@anthropic-ai/sandbox-runtime`.** The latest release, 0.0.83, still depends on `zod ^3.25.0`, and the advisory covers every Zod v3 release, so npm reports no fix. It affects the root development graph and the sandbox example, not the shipped shrinkwrap. Upstream: [anthropics/sandbox-runtime#778](https://github.com/anthropics/sandbox-runtime/issues/778).
- **Firebase UUID.** Unchanged. The only fix npm reports is `firebase-admin` 14.5.1, a major bump from 13.10.0 that also needs a newer `firebase-functions`. npm marks `gaxios` as fixable, but `npm audit fix` on an isolated copy cleared none of the eight records; 6.7.1 is the last `gaxios` 6.x release. Tracked in [#1116](https://github.com/volt-hq/Volt/issues/1116).
- **Broker Go modules.** Not changed here and not rerun locally. The 2026-11-29 scheduled run on Go 1.27.4 reported 11 advisories: the `x/net`, `x/crypto` and `goldmark` findings above, plus [GO-2026-6974](https://pkg.go.dev/vuln/GO-2026-6974) and [GO-2026-6975](https://pkg.go.dev/vuln/GO-2026-6975) in OpenTelemetry v1.46.0. The standard-library findings no longer appear on that toolchain. Tracked in [#1115](https://github.com/volt-hq/Volt/issues/1115).
- **Forge metadata.** [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv) still lists `<= 1.4.0` with no patched version, and npm still does not report it for the installed release. [#845](https://github.com/volt-hq/Volt/issues/845) stays open. Gondolin 0.14.0 no longer depends on `node-forge`; that upgrade was not taken here.

Reachability was not assessed for any advisory above. One narrow observation: nothing under `packages/*/src` imports `hono` or the MCP SDK's server modules.

## Follow-up 2026-12-01

The Firebase UUID finding, done for [#1116](https://github.com/volt-hq/Volt/issues/1116) on `94a5d8b80`. Only the Firebase functions manifest and lock change. No deployment was performed.

### Update taken

| Package | Before | After |
| --- | --- | --- |
| `firebase-admin` | 13.10.0 | 14.5.1 |
| `firebase-functions` | 7.2.5 | 7.3.0 |

- **`firebase-functions` stops at 7.3.0.** It is the first release that accepts `firebase-admin` `^14.0.0`. 7.4.0 also moves Express from 4 to 5, which this advisory does not need; the lock keeps Express 4.22.3.
- **The lock no longer contains `uuid`.** It goes from 252 packages to 219: 27 entries change version, 34 are removed and one is added (`@google-cloud/firestore-api`). The larger moves are `@google-cloud/firestore` 7.11.6 to 9.4.1, `@google-cloud/storage` 7.21.0 to 8.4.0, `google-auth-library` 10.7.0 and 9.15.1 to 11.3.4, `google-gax` 4.6.1 to 6.17.0, `jwks-rsa` 3.2.2 to 4.1.0 and `jose` 4.15.9 to 6.2.18.
- No update adds an install script. The lock was resolved from an isolated manifest and lock snapshot with the repository `.npmrc` (`min-release-age=2`).

`node scripts/audit-dependencies.mjs --graph firebase` goes from 8 moderate to **0**. The scheduled audit now fails on the root and sandbox graphs and on the broker job.

### Reachability before the update

The advisory covers `v3()`, `v5()` and `v6()` when the caller passes an output buffer. In the previous lock, three packages imported `uuid` 9.0.1: `gaxios` 6.7.1, `google-gax` 4.6.1 and `teeny-request` 9.0.0. Each called only `v4()` with no arguments, so the function was not exposed. The update clears the audit graph; it does not close a reachable flaw.

### Verification

Run on macOS with Node 22.23.5 and npm 10.9.9, the runtime the manifest declares, from an isolated copy of the functions directory.

- `npm ci --ignore-scripts`, `npm run check` and the **68** function tests passed. `index.test.js` replaces every Firebase module with a stub, so these tests do not exercise the SDK.
- Against the installed SDK, without stubs and without network access: `index.js` loads; the App Check, Messaging and Firestore entry points it calls exist, and `onRequest` accepts its options. Transaction and snapshot methods were not exercised.
- `firebase-admin` 14 reworked its errors, and the function disables a push target on three `messaging/*` codes. `messaging/invalid-registration-token`, `messaging/mismatched-credential` and `messaging/registration-token-not-registered` are the same strings in 13.10.0 and 14.5.1, and synthetic FCM `UNREGISTERED` and `SENDER_ID_MISMATCH` responses map to the same codes in both.

Not verified: Firestore, FCM and App Check against live services. That needs a deployment, with push delivery confirmed against the builds in `.github/ios-app-baseline.json`.

### What remains

The Zod, broker and Forge items above are unchanged, and so is the 2026-12-30 recheck date.

## Recheck 2026-12-04

The recheck scheduled for 2026-12-30, done early for [#1118](https://github.com/volt-hq/Volt/issues/1118) on `cb9eea59c` because the [2026-12-03 scheduled run](https://github.com/volt-hq/Volt/actions/runs/47075060137) reported new findings in the shipped shrinkwrap. No deployment, publication, repository-setting change or alert dismissal was performed.

### Updates taken

| Package | Before | After | Graphs | Advisories no longer reported |
| --- | --- | --- | --- | --- |
| `cross-spawn` (direct pin) | 7.0.6 | 7.1.2 | root, shrinkwrap | [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) |
| `cross-spawn` (under a development-only `execa` 1.0.0) | 6.0.6 | 6.0.10 | root | [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) |
| `glob` (direct pin) | 14.0.3 | 14.0.7 | root, shrinkwrap | [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) |
| `minimatch` (direct pin) | 11.0.4 | 11.0.10 | root, shrinkwrap | [GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4), [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) |
| `ws` (through `openai`, `@google/genai`, `@mistralai/mistralai`) | 8.21.0 | 8.23.1 | root, shrinkwrap | [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |
| `ws` (through `miniflare`, new parent-scoped override) | 8.21.0 | 8.23.1 | site | [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |
| `websocket-driver` (through `@firebase/database` and `faye-websocket`) | 0.7.5 | 0.8.3 | Firebase functions | [GHSA-c4gv-fww2-jp3r](https://github.com/advisories/GHSA-c4gv-fww2-jp3r), [GHSA-v36f-rjg3-3v46](https://github.com/advisories/GHSA-v36f-rjg3-3v46), [GHSA-9g4r-f5gq-qjrr](https://github.com/advisories/GHSA-9g4r-f5gq-qjrr), [GHSA-7487-9gcw-9w8w](https://github.com/advisories/GHSA-7487-9gcw-9w8w), [GHSA-v674-7268-hvqh](https://github.com/advisories/GHSA-v674-7268-hvqh), [GHSA-j7r2-xppq-m353](https://github.com/advisories/GHSA-j7r2-xppq-m353) |

- **The released v0.9.1 contains all four shrinkwrap findings.** Its shrinkwrap pins `cross-spawn` 7.0.6, `glob` 14.0.3, `minimatch` 11.0.4 and `ws` 8.21.0. The fix reaches users with the next release.
- **The new `minimatch` and `glob` pull in newer transitive packages.** `brace-expansion` moves from 5.0.12 to 5.1.2 and `@isaacs/nonrecursive-glob-match` from 1.0.3 to 1.1.0. Neither adds a dependency or an install script. The shrinkwrap stays at 274 packages.
- **The site override is temporary.** Every `wrangler` release up to 4.170.0 resolves a `miniflare` that pins `ws` at exactly 8.21.0. `wrangler` 4.171.0 moves it to 8.23.1, but it was published on 2026-12-03 and `min-release-age=2` excludes it. The override sits next to the existing `undici` and `sharp` ones and only changes the one `ws` entry. Drop it when `wrangler` is next bumped.
- **`websocket-driver` 0.8.3 also moves `websocket-extensions` from 0.1.4 to 0.3.0.** No other Firebase lock entry changes.

No update adds an install script. The repository `.npmrc` (`min-release-age=2`) applied to every resolution. The site and Firebase locks were resolved from isolated manifest and lock snapshots.

### npm results

"Before" is the 2026-12-03 scheduled run; no lock changed between that run and `cb9eea59c`. "After" is `node scripts/audit-dependencies.mjs` on this change.

| Graph | Before | After | Residual advisory |
| --- | --- | --- | --- |
| Root workspaces | 6 (1 critical, 4 high, 1 moderate) | 2 high | Zod v3 through the sandbox runtime |
| Shipped shrinkwrap | 4 (1 critical, 2 high, 1 moderate) | 0 | None reported |
| Sandbox standalone | 2 high | 2 high | Zod v3 through the sandbox runtime |
| Firebase functions | 1 critical | 0 | None reported |
| Site | 3 high | 0 | None reported |
| Gondolin standalone | 0 | 0 | None reported |
| With-deps standalone | 0 | 0 | None reported |
| Custom-provider-anthropic standalone | 0 | 0 | None reported |

The scheduled audit still fails on the root and sandbox graphs and on the broker job.

### Verification

Run on macOS with Node 26.4.0 and npm 11.17.0 unless noted.

- `node scripts/generate-coding-agent-shrinkwrap.mjs`, then `--check`: passed, **274 packages, including 11 platform entries**.
- From `packages/coding-agent`, the tests covering the `cross-spawn`, `glob` and `minimatch` callers (`child-process`, `model-resolver`, `package-manager`, `package-manager-script-policy`, `package-manager-stdio`, `store-inspector-plan`, `store-subprocess-env`, `review-state`, `review-work`): **237 passed**.
- `ws`: nothing under `packages/*/src` imports it; the Codex WebSocket transport uses the global `WebSocket`. From the root install, `ws` 8.23.1 completed a local round trip with per-message deflate, and `openai/realtime/ws` loads.
- Firebase functions, on Node 22.23.5 and npm 10.9.9 from an isolated copy: `npm ci --ignore-scripts`, `npm run check` and the **68** function tests passed. A local `faye-websocket` server and client exchanged a short and a 200,000-byte message over `websocket-driver` 0.8.3, and `@firebase/database-compat/standalone` loads. The function itself does not use Realtime Database.
- Site: `npm ci --ignore-scripts` and `npm run build` passed, **39 pages**, with the six spacing tests. A Miniflare worker served a WebSocket upgrade and echoed a message through workerd with `ws` 8.23.1. Nothing was deployed.
- `npm run check`: passed.

### Follow-ups

- **Zod v3 through `@anthropic-ai/sandbox-runtime`.** Unchanged. 0.0.83 is still the latest release and still depends on `zod ^3.25.0`; [anthropics/sandbox-runtime#778](https://github.com/anthropics/sandbox-runtime/issues/778) is open with no update since 2026-11-18. Not in the shipped shrinkwrap.
- **Firebase UUID ([#1116](https://github.com/volt-hq/Volt/issues/1116)).** Closed on 2026-12-01 by the follow-up above. The `websocket-driver` finding is separate and reached the lock through `@firebase/database`.
- **Broker Go modules ([#1115](https://github.com/volt-hq/Volt/issues/1115)).** Open, no pull request. The 2026-12-03 scheduled run on Go 1.27.4 reported 11 advisories, the same count as 2026-11-29, including [GO-2026-6974](https://pkg.go.dev/vuln/GO-2026-6974) and [GO-2026-6975](https://pkg.go.dev/vuln/GO-2026-6975). Not changed here.
- **Forge metadata ([#845](https://github.com/volt-hq/Volt/issues/845)).** [GHSA-86w9-cpqp-85rv](https://github.com/advisories/GHSA-86w9-cpqp-85rv) was updated on 2026-12-01 and now lists `<= 1.4.0` as vulnerable with 1.4.1 patched, so the installed 1.4.4 is outside its range and the metadata discrepancy recorded above no longer holds. The Gondolin example still pins 0.12.0; 0.14.0 drops `node-forge` and was not taken here. Whether #845 can close is left to the maintainer.

Reachability was not assessed for any advisory above.

Recheck when upstream releases appear, or no later than **2027-01-04**.

## Follow-up 2026-12-05

The broker Go findings, done for [#1115](https://github.com/volt-hq/Volt/issues/1115) on `6d70d82b0`. Only `services/relay-credential-broker/go.mod`, `go.sum` and `Dockerfile` change. No deployment was performed.

### Updates taken

| Module | Before | After | Advisories no longer reported |
| --- | --- | --- | --- |
| `golang.org/x/net` | v0.59.0 | v0.63.0 | GO-2026-6603, -6610, -6611, -6612, -6617, -6860, -6866 |
| `go.opentelemetry.io/otel`, `otel/sdk`, `otel/trace` (with `otel/metric`, `otel/sdk/metric`) | v1.46.0 | v1.48.0 | [GO-2026-6974](https://pkg.go.dev/vuln/GO-2026-6974), [GO-2026-6975](https://pkg.go.dev/vuln/GO-2026-6975) |
| `golang.org/x/crypto` | v0.57.0 | v0.60.0 | [GO-2026-5932](https://pkg.go.dev/vuln/GO-2026-5932) |
| `google.golang.org/appengine/v2` | v2.0.6 | v2.1.0 | [GO-2026-5320](https://pkg.go.dev/vuln/GO-2026-5320) (`github.com/yuin/goldmark` leaves the graph) |
| Build image | `golang:1.27.1-bookworm` | `golang:1.27.4-bookworm` | Standard-library advisories fixed in Go 1.27.2 and 1.27.3 |

- **goldmark could not be bumped directly.** No broker package imports it; v1.4.13 was selected through `appengine/v2` v2.0.6 → `x/text` v0.3.8 → `x/tools` v0.1.12, so `go mod tidy` drops a direct requirement and restores v1.4.13. `appengine/v2` v2.1.0 removes that path.
- **`appengine/v2` v2.1.0 raises `google.golang.org/api` from v0.278.0 to v0.287.1**, with `cloud.google.com/go/iam` v1.11.0, `longrunning` v1.2.0, `gax-go/v2` v2.23.0 and `enterprise-certificate-proxy` v0.3.17. `x/sync`, `x/sys`, `x/text` and `otel/auto/sdk` move with the bumps, and `otel/log` v1.48.0 is added.
- **The deployed image was built with an older Go than CI audits.** CI's `1.27.x` resolved Go 1.27.4, which hid the standard-library findings, while the Dockerfile pinned 1.27.1. Images built from this commit use 1.27.4; the running canary and production revisions do not change until they are redeployed.

### Verification

Run on macOS with Go 1.27.4 and govulncheck v1.9.0.

- `node scripts/audit-go-dependencies.mjs`: **212 modules, 0 advisories**, exit 0 (the 2026-12-03 scheduled run reported 11).
- `go mod verify`, `go build ./...` and `go vet ./...`: passed.
- `go test ./...` and `go test -race ./...` with `VOLT_TEST_DATABASE_URL` set to a disposable PostgreSQL 17.11 database: passed, including the database integration cases.

Not verified: a container build of the new image, and the broker against live Firestore, KMS, App Check and Cloud SQL. That needs the canary deployment. Reachability was not assessed.

## Follow-up 2026-12-22

New broker Go findings, done for [#1474](https://github.com/volt-hq/Volt/issues/1474) on `45e439776`. Only `services/relay-credential-broker/go.mod`, `go.sum` and `Dockerfile` change. No deployment was performed. The npm findings from the same run are tracked in [#1473](https://github.com/volt-hq/Volt/issues/1473) and not changed here.

The [2026-12-22 scheduled run](https://github.com/volt-hq/Volt/actions/runs/51092994083) reported 6 advisories on Go 1.27.4 and `golang.org/x/net` v0.63.0, all published on 2026-12-08.

### Updates taken

| Module | Before | After | Advisories no longer reported |
| --- | --- | --- | --- |
| Build image | `golang:1.27.4-bookworm` | `golang:1.27.5-bookworm` | [GO-2026-7037](https://pkg.go.dev/vuln/GO-2026-7037), [GO-2026-7038](https://pkg.go.dev/vuln/GO-2026-7038), [GO-2026-7039](https://pkg.go.dev/vuln/GO-2026-7039), [GO-2026-7049](https://pkg.go.dev/vuln/GO-2026-7049) |
| `golang.org/x/net` | v0.63.0 | v0.64.0 | [GO-2026-7051](https://pkg.go.dev/vuln/GO-2026-7051), [GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052), which Go 1.27.5 also fixes in the standard library |

- **Neither update is enough alone.** On Go 1.27.5 with `x/net` v0.63.0, the audit still reports GO-2026-7051 and GO-2026-7052.
- **v0.64.0 is the first fixed `x/net`.** v0.65.0 was not needed. No other module moves.

### Exposure before the update

Read from the code, not tested. GO-2026-7038 lets a small JSON body cost far more CPU and memory than its size, and the broker decodes request bodies with `encoding/json` before it has authenticated the caller. Its limits on body size, read time and concurrent requests bound the cost and do not remove it. The other five advisories were not traced.

### Verification

Run on macOS with Go 1.27.5 and govulncheck v1.9.0.

- `node scripts/audit-go-dependencies.mjs`: **212 modules, 0 advisories**, exit 0.
- `go mod verify`, `go build ./...` and `go vet ./...`: passed.
- `go test ./...` and `go test -race ./...` with `VOLT_TEST_DATABASE_URL` set to a disposable PostgreSQL 17.11 database: passed, including the database integration cases. `TestRegression349RestoredBackupReappliesCompletedDeletion` needs a Unix-socket database, and passed against one separately.
- The service builds for `linux/amd64` with Go 1.27.5 and `x/net` v0.64.0, and the registry serves the pinned digest for `golang:1.27.5-bookworm`.

Not verified: a container build of the new image, and the broker against live Firestore, KMS, App Check and Cloud SQL. That needs the canary deployment. The running canary and production revisions keep the Go they were built with until they are redeployed.

## Recheck 2026-12-22

The recheck scheduled for 2027-01-04, done early for [#1473](https://github.com/volt-hq/Volt/issues/1473) on `1a01e9ea6` because the [2026-12-22 scheduled run](https://github.com/volt-hq/Volt/actions/runs/51092994083) reported new npm findings. **No npm graph reports an advisory after it.** The Zod row was merged earlier the same day in [#1479](https://github.com/volt-hq/Volt/pull/1479). No deployment or publication was performed.

### Updates taken

| Package | Before | After | Graphs | Advisories no longer reported |
| --- | --- | --- | --- | --- |
| `semver` (direct pin) | 7.8.0 | 7.8.6 | root, shrinkwrap | [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) |
| `semver` (through `sharp` and `jsonwebtoken`) | 7.8.5 | 7.8.6 | site, Firebase functions | [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) |
| `semver` (under a development-only `execa` 1.0.0) | 5.7.2 | 5.7.3 | root | [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) |
| `vite` (through `vitest`, development only) | 7.3.7 | 7.3.8 | root | [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) |
| `parse5` (through `hast-util-from-html` 2.0.3 → 2.1.0 and `hast-util-raw` 9.1.0 → 9.2.2) | 7.3.0 | 8.1.1 | site | [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84) |
| `css-what` (through `svgo`, new parent-scoped override) | 7.0.0 | 8.1.0 | site | [GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4), [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942), [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff) |
| `zod` (through `@anthropic-ai/sandbox-runtime` 0.0.26 → 0.0.84, new parent-scoped override) | 3.25.76 | 4.6.7 | root, sandbox standalone | [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |

- **The released v0.9.5 pins `semver` 7.8.0.** It is the only one of these that users install with Volt. The fix reaches them with the next release.
- **`vite` stays on 7.x.** `vitest` also accepts 8.x, and `npm update` takes it there, which replaces Rollup with Rolldown. The advisory does not need that.
- **The `css-what` override is temporary.** `svgo` 4.1.0, the latest release, needs `css-what ^7`, and no 7.x is patched. Version 8 keeps the functions and token format that `svgo` and `css-select` use, drops the CommonJS build and needs Node 20.19. Drop the override when `svgo` moves to 8.x.
- **The Zod override is temporary too.** Drop it when `@anthropic-ai/sandbox-runtime` moves to Zod 4.
- **`parse5` 8.1.1 also moves `entities` from 6.0.1 to 9.0.0** in the site. No other lock entry changes.

No update adds an install script, and the repository `.npmrc` (`min-release-age=2`) applied to the site resolution. The three root entries and the Firebase entry were set to their exact versions from registry metadata, and `npm install --package-lock-only` left the root lock as it was.

### npm results

"Before" is `node scripts/audit-dependencies.mjs` on `1a01e9ea6`, which already has the Zod change. "After" is the same command on this change, exit 0.

| Graph | Before | After |
| --- | --- | --- |
| Root workspaces | 2 (1 critical, 1 moderate) | 0 |
| Shipped shrinkwrap | 1 moderate | 0 |
| Site | 10 (3 high, 7 moderate) | 0 |
| Firebase functions | 1 moderate | 0 |
| Sandbox, Gondolin, with-deps, custom-provider-anthropic standalone | 0 | 0 |

### Verification

Run on macOS with Node 26.4.0.

- `node scripts/generate-coding-agent-shrinkwrap.mjs`, then `--check`: passed, **278 packages, including 11 platform entries**.
- `semver`: the `package-manager` and `version-check` tests, which cover its two callers, passed (**151**), run through `vitest` with `vite` 7.3.8.
- Site: `npm ci --ignore-scripts`, `npm run build` (44 pages, 12 tests) and `npm run check` passed. The built site is byte-for-byte the one built before the update.
- `css-what`: the site does not turn on `svgo`, so it was also run directly. With 7.0.0 and with 8.1.0, `svgo` 4.1.0 gave the same output for 6 SVG files and 18 style selectors under 3 configurations each.
- Firebase functions, from an isolated copy: `npm ci --ignore-scripts`, `npm run check` and the **68** function tests passed.
- `npm run check` and `npm run check:release-security`: passed.

Not verified: the deployed Firebase function, which keeps the `semver` it was deployed with until it is deployed again. Reachability was read from the code for [#1473](https://github.com/volt-hq/Volt/issues/1473) and not tested.

## Recheck 2026-12-23

Done because the [2026-12-23 scheduled run](https://github.com/volt-hq/Volt/actions/runs/51364344137) failed with new findings, on `03ea627c9`. **No graph reports an advisory after it.** No deployment or publication was performed.

### Updates taken

| Package | Before | After | Graphs | Advisories no longer reported |
| --- | --- | --- | --- | --- |
| `domutils` (through `htmlparser2`) | 4.0.2 | 4.1.2 | root, shrinkwrap | [GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf), [GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr), [GHSA-qx47-vpjg-465w](https://github.com/advisories/GHSA-qx47-vpjg-465w), [GHSA-f3vc-4w2g-4762](https://github.com/advisories/GHSA-f3vc-4w2g-4762), [GHSA-5pwf-qwq7-cwxj](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj), [GHSA-pvqx-4ghw-x6gp](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp) |
| `domutils` (through `svgo`, by a new parent-scoped override of `css-select` 6.0.0 → 7.0.0) | 3.2.2 | 4.1.2 | site | the same six |
| `hono` (through `@modelcontextprotocol/sdk`) | 4.13.23 | 4.13.27 | root, shrinkwrap | [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) |
| `postcss-selector-parser` (through `postcss-nested`) | 6.1.5 | 6.1.6 | site | [GHSA-67xj-gfww-g738](https://github.com/advisories/GHSA-67xj-gfww-g738) |

- **The released v0.9.5 ships `domutils` 4.0.2 and `hono` 4.13.23.** No way to reach either fault through Volt was found by reading the code: `web-fetch.ts` uses only the `Parser` of `htmlparser2`, which does not call `domutils`, and the `hono` advisory is about its AWS Lambda adapters. The fix reaches users with the next release.
- **The `css-select` override is temporary.** No `domutils` 3.x is patched, and `svgo` 4.1.0, the latest release, needs `css-select ^6`. Version 7 is the one made for `css-what` 8, which is overridden already. Drop both when `svgo` moves to them.
- **`hono` 4.13.28 was a day old,** and `min-release-age=2` holds it back. The advisory does not need it.
- **What else moves:** `dom-serializer` to 3.2.0 and `entities` 9.0.0 with `domutils` in every graph. In the site also `domhandler` 6.0.1, `domelementtype` 3.0.0, and `boolbase` 2.0.0 and `nth-check` 3.0.1 under `css-select`; `cssesc` is gone. No package is new to a graph's names, and none has an install script.

### Go

The run reported six advisories in the standard library of Go 1.27.4 for the relay credential broker, all fixed in 1.27.5. The image has been built with 1.27.5 since the recheck above. The audit asked for `1.27.x` and got the release the runner had. It now reads the version from the broker's `Dockerfile`, so it scans what ships.

### Verification

Run on macOS with Node 26.4.0 and npm 11.17.0.

- `node scripts/audit-dependencies.mjs`: all eight graphs `ok`. Before, root, shrinkwrap and site had findings.
- `node scripts/audit-go-dependencies.mjs` with Go 1.27.5: **212 modules, 0 advisories**.
- `node scripts/generate-coding-agent-shrinkwrap.mjs`, then `--check`: passed, **278 packages, including 11 platform entries**.
- The 80 `coding-agent` test files that name `web_fetch` or MCP: **1,592** tests passed.
- Site: `npm ci --ignore-scripts`, `npm run build` (44 pages, 12 tests) and `npm run check` passed. The built site is byte-for-byte the one built before the update.
- The site does not turn on `svgo`, so it was also run directly. Before and after, it gave the same output for 3 SVG files and 18 style selectors under 3 configurations each.
- `npm run check` and `npm run check:release-security`: passed.

Recheck when the scheduled audit fails. It has no known findings left, so a failure now means a new one.
