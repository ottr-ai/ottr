# Runner model catalog (OTTR-1524)

## Problem

The model picker reads the board's own `omp models --json` catalog. A worker turn runs omp in the worker container, and that omp can list other models. VELV-437 got `anthropic/claude-opus-5-6:medium`. Its worker turn ended at once with `Model "anthropic/claude-opus-5-6:medium" not found`, and the card parked with a generic omp exit reason.

## Why the catalogs differ

Evidence from a worker container (omp 19.1.1):

- omp lists the models of a provider only when it holds a credential for that provider. `env -u ANTHROPIC_OAUTH_TOKEN omp models --json` lists 0 anthropic models. The same command with the token lists 23.
- The workers' own store (`/root/.omp/agent/agent.db`) holds no anthropic sign-in. A worker turn gets anthropic only as the token that the board lends for the turn's own model (`LENT_ENV` in `src/login.ts`). A `docker exec <worker> omp models` has no lent token, so it lists no Claude model. The board reads its own store, which holds the sign-in. This explains the operator's `omp models` difference.
- `claude-opus-5-6` is not in the bundled catalog of omp 19.1.1. With the provider credential but no network discovery, omp lists `claude-opus-5` and `claude-opus-5-5` only. Each worker turn home keeps its own `models.db` (not in `SHARED_AGENT`, `src/turnHomeSetup.ts`). Thus a turn resolves `claude-opus-5-6` only when its home's discovery with a provider credential succeeds.
- A fresh home with no credential for the provider, or with no discovered row, fails with the exact VELV-437 text: `Model "anthropic/claude-opus-5-6:medium" not found. Run "omp models" to see available models.`

## Behavior

1. Each worker answers `GET /models` (worker token, like `GET /signins`) with `{ "models": string[] }`: the chat selectors of `omp models --json`. When omp fails, it answers `{ "models": null, "error": string }`. The worker runs omp as `nobody` (65534) in a scratch home whose `agent.db` links to the shared store, with no `models.db`, so the probe sees what a fresh turn home sees. It never runs omp as root: omp sets its agent dir to 0700 and `agent.db` to 0600 when it opens them as their owner, and root owns the shared store, so a root probe locks every turn uid out. A copy of the store is no option: a copy with credentials can rotate OAuth refresh tokens away from the shared store.
2. The board probes `GET /models` of every worker url on the worker sign-in tick, at most once in 10 minutes, and keeps the last answer per runner. An unreachable worker, an old worker (404) or junk gives `null` (unknown). The same tick reads the lent providers from the board store. When the store exists but cannot be read, the lend is unknown and the check refuses nothing.
3. `runnerModelError(selector, runners, lent)` (`src/models.ts`) is the one rule. A model is available on the worker class when its provider is lent by the board, or when every worker with a known catalog lists its base selector (the thinking level is ignored). The reason names the model and each worker that cannot start it.
4. Pick time. These paths refuse a model with HTTP 400 and the reason when the card's project runs its work turns on the workers (not microVM mode, and the board has worker urls):
   - the card model switch (drawer)
   - task creation (composer)
   - follow-up and architecture-review creation
   The Model roles save refuses a changed role whose model the workers cannot start, as a field error on that role.
5. Picker. `GET /api/models` adds `unavailable: string` to each model that the worker class cannot start. The pickers (card drawer, composer, Model roles) show the row as disabled with the reason.
6. Turn start. A worker turn (not microVM) whose execution model the worker class cannot start parks `needs_you` before omp starts. The reason names the model and the runner.
7. Turn end. A turn whose omp died with `Model "<m>" not found` parks `needs_you` with a reason that names the model and the runner (`worker <host>`, the microVM runner, or the board server).

## Boundaries and error cases

- An unknown worker catalog never refuses (the gate assumption "allow the pick when the catalog cannot be read"). Steps 6 and 7 still catch a failure.
- The vm-runner and server-local runners have no probed catalog. A microVM project and a server-local turn skip steps 4 to 6. Step 7 covers them. Server-local turns read the board's own store, so the board catalog is their catalog.
- The picker marks come from the worker class for every card. A microVM project can see a mark for a model that its vm-runner can start.
- A lent provider never refuses. A failed discovery inside one turn home is not predictable at pick time. Step 7 covers it.

## Acceptance checks

- Two fake worker catalogs, one without a model that the board lists: the pick is refused with the reason, and a card already on that model parks at turn start naming the runner. The test fails on origin/main.
- An omp death with `Model "x" not found` parks naming the model and the runner.
- The picker shows the unavailable model as disabled with its reason (screenshots at desktop and phone width).

## Non-goals

No change to provider sign-in, the gateway, or omp. No new dependency. No prompt wording change.
