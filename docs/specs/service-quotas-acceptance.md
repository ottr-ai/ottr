# Service quota acceptance: OTTR-1107

## Result and boundary

Offline checks 1–12 passed. Check 13 passed for transport, logs, state, and missing credentials, but failed the proposed environment-to-worker boundary.
Live activation remains blocked. No real credential or authenticated PixelLab request was used.
The production source list remains empty. This task adds no source-list setting, secret store, configuration UI, or live source.

The [specification](service-quotas.md) defines the contract. The completed prerequisite reports record these commits:

- OTTR-1103: `94e9fbb` and `8dc0284`, shared contracts, transport, cache, and GMT retry dates.
- OTTR-1105: `904ee85`, shared state, hosted guards, and overview.
- OTTR-1106: `d4a617f`, real PixelLab decoder and built-in registry.

Assumptions before edits: the existing contract remains authoritative, a new coordinator represents restart, and all provider fixtures stay local.
A test-only environment resolver proves binding behavior. It does not establish an approved production secret channel.
Tests generate harmless UUID credentials. This prevents real credentials from entering source, fixtures, or reports.

## Commands and observed results

Commands ran from the task worktree. The logs below reside in `/tmp`, not the repository.

| Key | Exact command | Observed result |
| --- | --- | --- |
| P/H/C/S | `bun test src/serviceQuotaPixellab.test.ts src/serviceQuotaHttp.test.ts src/serviceQuotas.test.ts src/ui/socket.test.ts` | 185 passed, 0 failed. Log: `/tmp/ottr1107-focused-final.log`. |
| A | `bun test src/app.test.ts -t 'service quota runtime integration'` | 11 passed, 0 failed. Log: `/tmp/ottr1107-app-final.log`. |
| U | `bun test src/ui/app.test.tsx src/ui/settings.test.tsx -t 'service quotas in the overview\|provider sign-in actions'` | 14 passed, 0 failed. Log: `/tmp/ottr1107-ui-tests.log`. |
| Schema | `bun /tmp/ottr1107-schema-smoke.ts` | Exit 0. This file contained the exact public-schema smoke from the specification. |
| Install | `bun install --frozen-lockfile` | Exit 0. Bun installed 341 locked packages without a lockfile change. |
| Worker boundary | `bun /tmp/ottr1107-worker-boundary.ts` | Exit 1. A generated arbitrary environment binding survived `childEnv`. |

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
README lines 100–104 remain accurate: the source list is internal and empty, and live activation requires separate approval.

### 13. Redirects, logs, workers, state, and missing secrets — partially blocked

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

The worker probe used only a generated reference and value:

```ts
const reference = `SERVICE_QUOTA_ACCEPTANCE_${crypto.randomUUID().replaceAll('-', '')}`;
const credential = crypto.randomUUID();
const classic = childEnv({ base: { [reference]: credential } });
const vm = vmEnv({ boardUrl: 'http://localhost', token: crypto.randomUUID(), layerEnv: null });
const leaked = classic[reference] === credential;
console.log(JSON.stringify({
  classicWorkerWouldReceive: leaked,
  vmInheritsAmbientSource: Object.hasOwn(vm, reference),
  realCredentialUsed: false,
}));
process.exitCode = leaked ? 1 : 0;
```

Observed output, with exit 1:

```json
{"classicWorkerWouldReceive":true,"vmInheritsAmbientSource":false,"realCredentialUsed":false}
```

`startWorkerRun` spreads `process.env` into `workerBase`, applies `childEnv`, and sends that environment to `runWorker`.
`childEnv` removes known private names, not an arbitrary future service credential name.
The probe proves this filter gap. It does not claim an actual credential reached a worker or that a live source exists.
A private resolver closure in offline tests cannot prove the safety of an undefined operator setup channel.
No runner behavior changed because the approved channel and credential reference remain undefined.

## Live approval prerequisite

The operator must identify a server-only setup channel that excludes workers, project Env, browser state, and logs.
That channel needs its own worker-boundary proof before a real read can qualify as accepted.
A proposed source identity is `pixellab-primary`, adapter `pixellab-v2`. It is not configured or active.
Any later authenticated read requires separate explicit approval for exactly `GET https://api.pixellab.ai/v2/balance`.
The proposed safe report contains HTTP outcome, schema validity, and metric kinds only, without balances, plan, status text, or secrets.
No generation request, deployment, or automatic source activation forms part of this acceptance task.
