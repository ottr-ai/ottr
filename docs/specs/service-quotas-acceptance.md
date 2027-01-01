# Service quota acceptance: OTTR-1107

## Result and boundary

Offline checks 1–13 passed for the original implementation, but review found gaps in its container boundary.
The isolated helper replaces the unsafe shared-container instructions. No real credential or authenticated PixelLab request was used.
The production source list remains empty. This task adds no source-list setting, secret store, configuration UI, or live source.

The [specification](service-quotas.md) defines the contract. The completed prerequisite reports record these commits:

- OTTR-1103: `94e9fbb` and `8dc0284`, shared contracts, transport, cache, and GMT retry dates.
- OTTR-1105: `904ee85`, shared state, hosted guards, and overview.
- OTTR-1106: `d4a617f`, real PixelLab decoder and built-in registry.

Assumptions before edits: the existing contract remains authoritative, a new coordinator represents restart, and all provider fixtures stay local.
The first pass used a test-only environment resolver. The operator then approved a server process environment channel, not live activation.
Tests generate harmless UUID credentials. This prevents real credentials from entering source, fixtures, or reports.
The reserved name began as a gate-proposed assumption. The operator later approved `PIXELLAB_API_TOKEN` for one server-side read.
The operator later approved an isolated helper container instead of shared-server provisioning. The production source list remains empty.

## Commands and observed results

Commands ran from the task worktree. The logs below reside in `/tmp`, not the repository.

| Key | Exact command | Observed result |
| --- | --- | --- |
| P/H/C/S | `bun test src/serviceQuotaPixellab.test.ts src/serviceQuotaHttp.test.ts src/serviceQuotas.test.ts src/ui/socket.test.ts` | 185 passed, 0 failed. Log: `/tmp/ottr1107-focused-final.log`. |
| A | `bun test src/app.test.ts -t 'service quota runtime integration'` | 11 passed, 0 failed. Log: `/tmp/ottr1107-app-final.log`. |
| U | `bun test src/ui/app.test.tsx src/ui/settings.test.tsx -t 'service quotas in the overview\|provider sign-in actions'` | 14 passed, 0 failed. Log: `/tmp/ottr1107-ui-tests.log`. |
| Schema | `bun /tmp/ottr1107-schema-smoke.ts` | Exit 0. This file contained the exact public-schema smoke from the specification. |
| Install | `bun install --frozen-lockfile` | Exit 0. Bun checked 341 installs across 415 packages without changes on the resumed turn. |
| Channel | `bun test src/serviceQuotaSecrets.test.ts src/runner.test.ts src/workers.test.ts src/vmRunner.test.ts -t 'service quota'` | 22 passed, 0 failed. |
| Extended acceptance | `bun test src/serviceQuotaSecrets.test.ts src/serviceQuotaPixellab.test.ts src/serviceQuotaHttp.test.ts src/serviceQuotas.test.ts src/ui/socket.test.ts` | 194 passed, 0 failed. Log: `/tmp/ottr1107-channel-acceptance.log`. |

P means `src/serviceQuotaPixellab.test.ts`. H means `src/serviceQuotaHttp.test.ts`.
C means `src/serviceQuotas.test.ts`. S means `src/ui/socket.test.ts`.
A means `src/app.test.ts`. U means the two UI test files in the table.
Test names below are exact unless a parameter expansion is explicit.
The final card report records `bun run check` and full `bun test` results after the final edit.
Mutation gates remain excluded because this is an implementation acceptance work turn.

The public-schema smoke printed:

```text
PASS: 2 TypeScript contract blocks parse
PASS: v2 GET balance path, bearer auth, and documented 200/401 responses
PASS: example required fields and balances: USD 10.5; generations 450; reported total 2000
```

It fetched only `https://api.pixellab.ai/v2/openapi.json`, without authentication.

## Numbered acceptance evidence

### 1. Exact read-only request — passed

P: `reads the documented fixture with one fixed authenticated balance GET`.
A: `real PixelLab balances reach HTTP, WebSocket, and the overview and survive a failed refresh`.

The instrumented transport asserts exactly `GET https://api.pixellab.ai/v2/balance` before it routes to an isolated listener.
The listener checks bearer binding, `Accept: application/json`, the GET method, and an empty request body.
Exact request counts and paths exclude generation calls and v1 fallback.
An attempted endpoint override does not change the adapter endpoint.

### 2. Separate documented balances — passed

P: `reads the documented fixture with one fixed authenticated balance GET`.
P: `discards extra fields at every level rather than deriving resets, totals or percentages`.
A: the real PixelLab integration test named in check 1.

The fixture contains both `credits` and `subscription`, as `BalanceResponse` requires.
The full metric assertions preserve 10.5 USD, 450 generations, and provider total 2000.
Both reset dates remain null. USD has no invented total, plan, or subscription status.
Neither balance acquires a percentage, usage window, or inferred entitlement.
The real overview renders both units separately.

### 3. Every valid numeric and optional variant — passed

P: `accepts each optional omission, nullable plan, every documented status and unknown text`.
P: `preserves signed, fractional, zero and over-total balances without inferred entitlements`.

The cases cover each discriminator omission, plan omission, combined omissions, null plan, and empty or unknown status text.
They also cover `active`, `trial`, `expired`, `none`, and `enterprise`.
Negative and fractional USD, generations, and totals retain their values.
Zero totals remain zero. Generations above total remain valid, including a zero total.
Large and small finite values remain numeric, without a percentage calculation.

### 4. Invalid responses and transport limits — passed

P expands each invalid case into `<case>: preserves the whole old sample and rejects a first sample`.
Cases cover missing objects and every required field, string numbers, wrong types, malformed JSON, non-finite overflow, and present discriminator mismatches.
The matrix rejects wrong plan types, a v1 root balance, and null, primitive, array, or empty envelopes.
It rejects status and plan strings with 257 UTF-16 units, including supplementary Unicode characters.

P: `accepts 256 UTF-16-unit display strings and exactly 64 KiB` checks valid boundary values.
H: `accepts the exact 64 KiB streamed boundary and rejects one extra byte`.
H: `counts decompressed UTF-8 bytes instead of compressed bytes or UTF-16 units`.
H: `cancels an oversized stream without waiting for EOF`.
C: `enforces 32 metrics and UTF-16 display limits without truncation`.

Each invalid snapshot produces an explicit error. It never replaces a prior successful balance with zero.

### 5. Whole-sample failure sequences — passed

P uses the same suffix above for both exact case names:

- `valid fresh credits and invalid subscription reject the whole source`
- `invalid credits and valid fresh subscription reject the whole source`

Each case starts with success, then checks whole-sample stale retention and the original `observedAt` value.
Each case also checks a first-read failure with `sample: null`.
The same sequence covers every invalid case in check 4, plus 401, 403, 429, 404, 503, and network exceptions.
P: `the bounded reader times out without replacing old data or creating a first sample` adds the real timeout sequence.
P: `refuses redirects to a second origin without forwarding any credential` adds redirect failure sequences.

C tests both `<code> preserves the whole old sample` and `<code> has no sample on first failure`.
Codes are `authentication`, `rate_limit`, `timeout`, `network`, `http`, `invalid_response`, and `internal`.
C: `rejects either invalid metric without partial updates, then recovers` proves whole-source recovery.
C: `exceptions and raw adapter fields never enter public state or captured logs` covers a thrown adapter exception after success.

### 6. Cache, concurrency, deadlines, retries, and freshness — passed

A: the real PixelLab integration test checks eight concurrent state requests before eligibility and during a held refresh.
Both groups leave the provider request count unchanged. The held refresh does not block HTTP state.
A: `state requests read only cache and a fast source publishes while a slow source stays active` proves source independence.
A: `service reads complete while a statistics sampler request remains active` proves sampler independence.

C: `limits board concurrency and starts queued sources on completion` holds four requests and queues two sources.
C: `obsolete attempts retain global slots as well as same-source slots` covers ignored-abort concurrency.
C: `uses completion times and publishes freshness once while a request stays active` checks the exact five-minute boundary.
A: `five-minute expiration publishes during an active refresh and errors retry only when due` checks state publication and retry timing.

C: `honors longer rate delays but not shorter hints or hints on other failures` checks the retry deadline and one millisecond before it.
H: `accepts integer and HTTP-date retries and ignores invalid headers`.
H: `HTTP-date retries use GMT in every server time zone` covers UTC, New York, and Kolkata.
H: `retry seconds obey exact integer arithmetic through the public reader` supplies the property test.

H: `one real ten-second deadline covers delayed headers and delayed body` completed with timeout at the shared deadline.
H: `caller abort interrupts both headers and body` covers both socket phases.
The two real deadline tests each took about ten seconds. No fake timer replaced the transport deadline.

### 7. Rebind, restart, environment, and obsolete results — passed offline

C: `clears state and publishes before resolver and factory inspect a replacement` checks rebind and configuration changes.
The resolver and factory see no old sample, error, or completed request time.
C tests `401 pauses until explicit rebind and never rereads environment automatically` and its 403 counterpart.

New P tests are `<status> pause ends on restart and server environment changes require rebind or restart`, for 401 and 403.
They use a generated environment name and three harmless values through the real reader and local listener.
Startup resolves the first value. An external change leaves the current reader bound to that value.
Rebind clears state and resolves the second value. Authentication failure pauses reads despite another environment change.
A new coordinator clears the sample and pause, then reads with the third value.
These P tests inject a resolver that rereads test environment values.
The capture helper consumes its environment at startup. Rebind resolves its private snapshot, but shared-server provisioning is not approved.

C expands `<lifecycle> ignores late <outcome> even when the reader ignores abort` into nine tests.
Lifecycles are `rebind`, `remove/add`, and `setSources`. Outcomes are `success`, `failure`, and `throw`.
The replacement keeps the same credential, so isolation does not depend on credential contents.
C: `disposal is terminal and rejects every late completion and lifecycle call` covers terminal shutdown.

Source inspection confirms a coordinator-local counter in `createServiceQuotaCoordinator` and `++revision` in `newBinding`.
Removal does not reset that counter. The attempt checks binding identity, reader identity, and captured revision before publication.
Numeric monotonicity has source evidence, not a private-counter assertion. The tests assert its observable isolation without a test-only runtime API.
State and log tests exclude revisions, credential references, and credential values.

### 8. Account and identity isolation — passed

P: `keeps two account factories, readers, credentials, samples and failures independent`.
C: `two accounts retain separate bindings and whole samples despite equal labels`.

The tests check distinct readers and factory calls, bound bearer values, separate samples, completion times, errors, and schedules.
Every real reader uses the fixed endpoint. One authentication failure does not stop the other account.
C: `preflights duplicate IDs before resolution and preserves first-position order` proves no reader starts for conflicting IDs.
C: `rejects whole snapshots, duplicate IDs, unknown kinds and missing nulls` rejects duplicate metric IDs.
H: `rejects malformed JSON and invalid whole normalized snapshots` also checks duplicate metric IDs through the HTTP reader.
U: `model quotas coexist with ordered service identities and equal labels` proves equal labels do not merge sources or hide model quota.
U: `equal metric labels retain their order and only reported dates appear` proves distinct metric rows survive equal labels.

### 9. Windows and properties — passed

C: `copies known fields and preserves signed, fractional balances and raw windows` covers unknown dates, zero limits, and over-limit usage.
C: `properties enforce window nonnegativity and timestamp order` covers known dates and rejects invalid order or invalid timestamp values.
C: `properties preserve every finite balance and explicit unknowns`.
C: `properties enforce display caps and stable units`.
C: `unit changes reject a source snapshot until explicit rebind` preserves unit history across an omitted metric.

P: `finite provider values preserve exact numbers, unknowns and stable units` uses generated documented envelopes through real HTTP.
P: `invalid boundary values always reject both metrics` checks string numbers, long labels, and overflow through the real reader.
U: `zero windows show raw values and positive windows retain over-limit percentages` checks visible window behavior.

### 10. Model and scheduler isolation — passed

A: `service labels cannot release model holds, schedule work, or change model selection` checks actual stored hold fields and model roles.
The real PixelLab integration test repeats model-helper and scheduler assertions after success, expiry, and failure.
A matching `zai` service label and an unknown model leave `forModel`, `tightestFor`, and `usageReset` unchanged.
U: `services remain visible without model quota and never supply the bar metric` covers absent model data.
S: `state frames pass service quotas through but lastQuota stays model-only`.
S: `polling passes service quotas through but lastQuota stays model-only`.

### 11. Hosted omission and HTTP/WebSocket behavior — passed

A: `hosted HTTP and development WebSocket omit configured PixelLab sources without provider requests`.
This test configures the real adapter with a local transport. Resolver calls, factory calls, and listener requests all remain zero.
Authenticated hosted HTTP and enabled development WebSocket frames omit `serviceQuotas` before serialization.
A: `service state keeps direct-loopback and public auth rules and production WebSocket refusal` checks production `/api/ws` returns 404.
A: `development WebSocket publishes the same cached service sample as HTTP`.
The real PixelLab integration test also compares HTTP and WebSocket snapshots after success and failure.

### 12. Overview and keyboard access — passed

The real PixelLab integration test renders `SystemBar` from returned shared state.
The U command also passes coexistence, units, stale-age, unknown-data, plain-text provider label, and sign-in action tests.
The sign-in tests are `Sign out confirms the matching action and Cancel keeps the sign-in` and its `Remove` counterpart.
No model sign-in code changed.

A temporary local browser harness used the real PixelLab reader, coordinator, `SystemBar`, and project CSS.
It displayed only the documented fixture. A copied stale display fixture used a six-minute age beside the fresh fixture.
The separate integration test above proves the shared-state connection, not a fabricated browser API response.

Observed browser actions:

```js
await tab.press('Tab');
await tab.press('Enter');
await tab.waitForSelector('#system-detail:popover-open');
await tab.press('Escape');
await tab.press('Space');
await tab.waitForSelector('#system-detail:popover-open');
```

Tab reached the named overview button with `:focus-visible`. Enter and Space opened the native popover. Escape closed it.
The accessible name included running count, waiting count, and model quota. Status and error text appeared beside distinct units.
The desktop checks used 1280×1100 in both themes. The narrow check used 375×950 with no horizontal overflow.
The narrow popover had x=12, width=351, and right=363 inside the 375-pixel viewport.
The overview browser recorded no page errors.

Proof files are `shots/quota-acceptance-dark.png`, `shots/quota-acceptance-light.png`, and `shots/quota-acceptance-mobile.png`.
Each direct `page.screenshot({ path })` call wrote its file without image bytes through agent text.
All three files had signature `89 50 4e 47 0d 0a 1a 0a`.
A separate incomplete Settings browser fixture failed on missing unrelated Git-host data. It supplies no sign-in acceptance claim.
The sign-in evidence comes from the passing behavioral tests, not that fixture.

No visible UI source changed. The detector, blind-change check, and README screenshot refresh therefore did not apply.
The README describes the internal, empty source list, the reserved server channel, and the separate live approval requirement.

### 13. Redirects, logs, workers, state, and missing secrets — container proof pending

P: `refuses redirects to a second origin without forwarding any credential` records zero requests at the destination listener.
H: `never follows 301, 302, 307 or 308 redirects` checks all four statuses.
The P failure matrix captures log, info, debug, warn, and error output and excludes credentials, references, and raw provider text.
C: `exceptions and raw adapter fields never enter public state or captured logs`.
C: `reader and publication exceptions produce safe errors without lost slots`.
The real PixelLab integration test excludes credentials and references from HTTP state, WebSocket state, rendered markup, and captured logs.

H: `a missing server secret sends no request through the trusted HTTP adapter` seeds its endpoint with its own listener host and port.
It asserts zero listener requests, then proves the route works after a harmless credential and rebind.
A: `missing credentials preserve configuration order and send zero requests to the bound listener` provides the application-level negative proof.
P: `missing credentials create no reader and cause zero requests` adds the fixed-endpoint factory guard.

The initial arbitrary-name probe failed. It showed why an undefined environment channel could not qualify as server-only.
The operator then selected the server process environment channel and asked to secure it before activation.
The fixed reserved name is `PIXELLAB_API_TOKEN`. The existing project key `PIXELLAB_API_KEY` remains separate.

Before the runtime fix, these generated-secret commands failed:

| Command | Observed result | Log |
| --- | --- | --- |
| `bun test src/runner.test.ts -t 'service quota'` | 0 passed, 5 failed | `/tmp/ottr1107-channel-runner-red.log` |
| `bun test src/workers.test.ts src/vmRunner.test.ts -t 'service quota credential'` | 0 passed, 8 failed | `/tmp/ottr1107-channel-worker-red.log` |
| `timeout 30s bun test src/serviceQuotaSecrets.test.ts -t 'real startup capture'` | 0 passed, 1 failed with deletion and scrubbing removed | `/tmp/ottr1107-channel-capture-red.log` |
| `bun test src/serviceQuotaSecrets.test.ts -t 'real Git helper'` | 0 passed, 1 failed before explicit child environments | `/tmp/ottr1107-channel-git-red.log` |

The subprocesses used an isolated home and an allowlisted environment with a generated reserved value.
No real credential entered these fault drills.
The property failures used seed 42. Explicit empty-map examples preserve their failure cases.
The startup fault drill read only its own `/proc/self/environ`. It could not signal an unrelated process.

The subprocess test found a second gap: Bun's default spawn environment retains startup values after `process.env` deletion.
A generated-value probe found a leak with Bun defaults, but not with explicit `env: process.env` or Node's child-process default.
The regression then proved the leak through real synchronous Git helper lookup and asynchronous SSH keyscan execution.
Their test executables report only presence, never a secret value.
The fix supplies the current environment explicitly to those helpers and every other server-side Bun call that lacked it.
This adds the same explicit environment to worker sign-out, Python setup, tool extraction, sandbox Git, and release-line Git scans.
The separate VM daemon and guest executables never receive this server-only channel.

The new `src/serviceQuotaSecrets.test.ts` tests prove:

- `only the exact internal reference permits the startup snapshot`
- `empty and unapproved sources neither read nor retain a credential`
- `filter removes only the reserved name and is idempotent`
- `capture grants only the exact authorized reference for arbitrary names`
- `the captured resolver reaches the real PixelLab reader and rebind keeps the snapshot`
- `an environment value alone activates no source or request`
- `missing, blank, and control credentials remain safe configuration errors`
- `real Git helper children use the current environment after startup capture`
- `real startup capture prevents child inheritance and restart captures a new value`

The negative HTTP fixtures seed their own listener host and port and assert zero requests.
Positive controls then prove that the same targets accept one generated-credential request.
The startup test covers configured and empty source lists, fresh subprocesses, child inheritance, and Linux startup memory.
The private snapshot test uses the documented envelope and asserts the exact fixed GET before its local HTTP bridge.

The caller census covers these paths:

- `server.ts` consumes the reserved name before startup work can spawn children.
- `childEnv` strips it from local and classic launch environments, including explicit bases.
- `resolveIdentityEnv` strips it before the Git identity probe.
- `vmEnv` strips it after the microVM environment merge.
- `withoutServerSecrets` filters isolated local, classic, and microVM secondary `githubReadEnv` inputs.
- Isolated local merge preparation strips the reserved name before the model preflight probe.
- `dispatchRun` filters primary and secondary maps before serialization, including direct callers.
- `runChildEnv` filters the final classic merge, including daemon environment and secondary inputs.
- `serveVmRunner` filters the final guest merge after `githubReadEnv`.

The production source list remains empty. No real credential reached a worker in this test.

## Live approval prerequisite

The operator approved one authenticated read through `PIXELLAB_API_TOKEN` in an isolated helper container.
The operator will execute it personally. The agent does not receive the credential.
The fixed source is `pixellab-primary`, adapter `pixellab-v2`.
The sole approved request is `GET https://api.pixellab.ai/v2/balance`.
The permitted report contains HTTP outcome, schema validity, and metric kinds only, without balances, plan, status text, or secrets.
Private operator provisioning and the actual live result remain pending. Offline tests do not count as a live account read.
No generation request, deployment, or recurring source activation forms part of this acceptance task.

## Operator command

Prerequisites:

1. Build or select a trusted image that contains this commit. This task does not build or deploy an image.
2. Provision `PIXELLAB_API_TOKEN` only in the private operator session on the Docker host.
   Never put it in the shared server container, Compose `.env`, Settings → Env, worker configuration, or command arguments.
3. Set `OTTR_QUOTA_IMAGE` to that image. Keep the board's internal source list empty.
4. Run the offline container acceptance below before the approved live read.
5. Disable shell tracing. Use an operator terminal, never an agent or worker terminal.

Run once from the trusted checkout:

```sh
docker compose --progress quiet --env-file /dev/null --project-name ottr-quota-once -f docker-compose.quota.yml run --no-deps --pull never -T quota
```

Use this standalone file alone. Do not combine it with `docker-compose.yml` or use `exec server`.
The helper receives only the named token from the operator environment, plus the trusted image's fixed environment.
It has its own PID namespace, no shared mounts, no healthcheck, no init wrapper, and no published ports.
It runs only Bun as a non-root user, with a read-only filesystem, no capabilities, and no privilege escalation.
`--no-env-file` prevents Bun from loading dotenv files. The Compose flag disables its automatic dotenv input too.
The helper consumes the reserved value, then calls the bounded PixelLab reader once.
The ten-second deadline and 64-KiB body limit remain active. Redirects and retries remain disabled.
It starts no board, scheduler, or worker. Recurring activation remains disabled.

Docker administrators can inspect container metadata, including the token. Keep Docker access restricted to trusted operators.
The stopped container retains that metadata. This task neither removes containers nor changes the shared server.

A successful response prints this safe shape, not an account balance:

```json
{"httpOutcome":{"status":200,"result":"success"},"schemaValidity":"valid","metricKinds":["balance","balance"]}
```

Exit 0 means a successful, schema-valid response. Exit 1 means failure.
A missing or invalid token produces `configuration` with a `null` HTTP status and no request.
Task markers, hosted mode, or command arguments produce `refused` before credential lookup.
Provider failures report only a fixed result code and the observed HTTP status, if available.
Raw response bodies, error messages, credentials, labels, units, and amounts never form part of the summary.
Environment guards alone cannot prove isolation. The standalone container definition supplies the required execution boundary.

Return only the JSON summary and exit code. Do not return environment output, raw HTTP output, or deployment configuration.
A further authenticated attempt requires renewed approval. Do not put this command in a scheduled job.

## Operator command offline checks

`bun test src/serviceQuotaReadOnce.test.ts src/serviceQuotas.test.ts` passed 64 tests with zero failures.
The tests use generated credentials and the documented `BalanceResponse` fixture.
They exercise the real private capture helper, PixelLab reader, and bounded transport through isolated local listeners.
The request assertion checks exactly `GET https://api.pixellab.ai/v2/balance`, bearer binding, no body, and manual redirects.
Negative fixtures seed their own listener target and prove zero requests. A positive control proves the same target works.

Behavioral regressions include:

- `the real reader sends one exact GET and returns only the approved summary`
- `missing and invalid credentials send zero requests to their seeded listener`
- `arguments, task markers, and hosted mode refuse before credential access`
- `HTTP %s returns a safe failure without retry`, for 401, 403, 429, and 503
- `%s response exposes no body or partial values`, for malformed and oversized bodies
- `redirects never reach the second listener`
- `network and capture exceptions expose no exception text`
- `an ignored abort still ends once at the transport deadline`
- `provider text and numeric variations cannot change the safe summary`, with the fixed property seed
- `the CLI prints only safe JSON and exits without another read`
- `the CLI ignores dotenv and refuses task execution without any request`

The subprocess tests run the actual Bun command with an isolated synthetic environment and a test-only local transport.
They check stdout, stderr, exit codes, and request counts. No real token or authenticated PixelLab call enters these tests.
The original shared-server command was unsafe. Scrubbing the board process did not remove the token from Tini or later healthchecks.
The isolated container replaces that command, without any shared-server configuration change.

## Isolated container acceptance

The local regression uses generated tokens and three real process levels.
It proves that a clean task can still read a contaminated ancestor and independently launched healthcheck after board-process scrubbing.
Its clean control provisions neither ancestor nor healthcheck and returns false for both reads.
The daemon-inspection regressions reject shared PID namespaces, init wrappers, healthchecks, mounts, privilege, and incomplete execution.

Run the local checks:

```sh
bun test scripts/service-quota-container-smoke.test.ts src/serviceQuotaReadOnce.test.ts
```

Docker is unavailable in the work container. The following Docker-host acceptance remains unverified here.
The host script generates its own token and never uses the operator's real token.
It checks the effective Docker configuration, not just the Compose text.
An unsafe fixture proves both leaks. A clean sibling fixture proves their absence while the isolated helper retains a synthetic token.
The helper then exercises the real reader through a local listener and asserts the approved summary.
Every failed assertion or incomplete probe exits nonzero. The script reports no credential or account values.

From the trusted checkout on a Docker host, build and run:

```sh
docker build -f Dockerfile.worker -t ottr-quota-acceptance:local .
OTTR_QUOTA_IMAGE=ottr-quota-acceptance:local bun --no-env-file scripts/service-quota-container-smoke.ts
```

Restore: no shared-server setting or deployment changes, so no restore command is needed.
Fixtures exit naturally. The script sends no termination signal and leaves stopped containers intact for operator inspection.
The actual live account result remains a separate operator step. Do not treat the synthetic acceptance as a live read.
