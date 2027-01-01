# Project default model (OTTR-1734)

## Problem

Cards the board files by itself carry no model: the retro pass
(`src/supervisor.ts retroPass`), the small work-check findings follow-up
(`fileSmallFindingsFollowUp` in `src/turn.ts`), and every other `createTask`
call without a model. Such cards run on the board's `default` role. A person
can set a model per card, but board-filed cards never get one, and a backlog
card refuses a model switch (`/tasks/:id/model` answers 409). A project that
wants all its cards on one model (my-rpg on `anthropic/claude-opus-5-6:medium`)
needs a per-project setting.

## Behavior

1. Project settings gain `defaultModel: string | null` (default `null`). The
   setting lives in the per-project settings JSON in `tasks.db`
   (server-only state), validated per key by a `SETTINGS_SHAPES` entry
   (`string|null`) like `targetBranch`. No schema migration: the settings
   table is a JSON key-value store, and a missing key keeps the default.
2. Save validation (`POST /api/projects/:project/settings`): a field parser
   accepts a string or null, trims, stores `""` as `null`, refuses control
   characters and values over 200 characters; then the route validates the
   selector with the card rule (`cardModelResponse` in `src/app.ts`):
   `cardModelError` against the model catalog plus the worker-class check
   (`workerModelError`). An unknown selector answers 400 and nothing applies.
3. One rule decides the model of a work, merge, or retro turn: the card's
   model, else the project's `defaultModel`, else what applies today (on a
   resume the saved session's model, else the `default` role of the board's
   `config.yml`). The setting reaches cards without a model of their own from
   their next turn: the turn start reads it the same way a card model switch
   lands. The rule lives in `src/quotaDispatch.ts` beside `turnChainKey`, so
   the quota check and the run resolve the same model:
   - `cardOrProjectModel(cardModel, projectDefault)`: the trimmed card model,
     else the trimmed project default, else null — the shared rung pair.
   - `turnChainKey(cardModel, projectDefault?)`: the chain key — card model,
     else project default, else `"default"`.
   - `resolveExecModel` (worker turns, `src/turn.ts`): card, project default,
     saved session model, default role.
   - `earlyQuotaPick` (turn start, `src/turn.ts`): the chain key through
     `turnChainKey` and the local turn primary card, project default, saved
     session model, default role.
   - `resolveRunModel` (the `--model` a local turn passes, `src/turn.ts`):
     the quota fallback, else card, project default, restore fallback
     (default role).
   - `stampUsageHold` (settle, `src/turn.ts`):
     `turnChainKey(st.task.model, settings.defaultModel)`.
4. A card without a model shows the project's model as its default. One place
   decides this: `ProjectModelContext` (`src/ui/models.ts`) holds the default
   model of the surrounding project, and `useModels()` returns the catalog with
   that model as `defaultModel` and as the `default` role (the picker's Default
   row takes its label from that role). The trigger, the Default row and its
   quota, the Thinking control, the Resume button and the turn list read the
   catalog and know no project rule. The provider sits around the board, the
   card drawer, the New task dialog and the follow-up dialog. The follow-up
   dialog uses its target project. Display only: the stored card model stays
   empty, so a later setting change applies.
   The card chip: a running card names the model that runs (the card's model,
   else `lastModel`, which holds the open turn's model). Any other card that is
   not done names the model of its next turn: the card's model, else the
   project default, else `lastModel`, else `default`.
5. The worker-turn park message ("no model for this worker turn") names the
   project rung, so the message lists every rung it checked.

### Dispatch-point census (the quota rule's dispatch points)

The model a turn runs decides which provider's quota the start gate checks.
Every point that resolves or re-checks it:

1. Turn-start early pick `earlyQuotaPick` (`src/turn.ts`): chain key and
   local primary. Fixed here.
2. Start-gate late re-check `gateUsageStart` (`src/turn.ts`): re-picks on the
   early pick's primary and chain, resolves nothing itself. Covered by 1.
3. Settle stop fallback `stampUsageHold` (`src/turn.ts`): `turnChainKey` for
   `stopFallback` and the hold's chain. Fixed here.
4. Local run model `resolveRunModel` (`src/turn.ts`): the `--model` a local
   (merge, retro, server-side work) turn passes. Fixed here.
5. Worker execution model `resolveExecModel` (`src/turn.ts`): the model a
   worker turn runs and lends a token for. Fixed here.
6. The worker-turn start park (`gateTurnStart`): fires only when no rung
   resolves; its message text lists the rungs. Message text updated.
7. The Resume action of a held card (`POST /tasks/:id/model` with `resume`,
   `src/app.ts`): refuses a provider that is still out of quota. It reads
   `turnChainKey(pick, settings.defaultModel)`, so an empty pick checks the
   project's model. Without a project default the key is `default`, which names
   no provider: the check passes and the start gate decides, as before.
8. The prompt gate and the checks keep their roles (non-goal): they read
   their own role keys and never this rule.

## Boundaries and error cases

- A project without the setting behaves exactly as today: `null` falls
  through every rung.
- A card with its own model ignores the setting (the card wins), on a first
  run and on a resume.
- The chain key of a project default resolves through `dispatchChain` like a
  card model does: primary = the selector, a quota hold names its provider.
- A stored value of the wrong shape (not a string or null) keeps the default
  in `getSettings`, like every setting.
- The settings page saves one field at a time. A patch that changes `microVm`
  and `defaultModel` together validates the model against the stored flag.
- The settings picker lists catalog models only; a stored selector the
  catalog dropped keeps its text with the `(not in the catalog)` note, the
  roles editor's rule.

## Acceptance checks

- A retro card and a model-less work card (the small-findings shape) run on
  the project's model: the turn row records it.
- A card with its own model keeps it; a project without the setting runs
  today's ladder (session model, else default role).
- An unknown selector gets 400 from the settings save; a valid selector
  saves and reads back; `""` stores null.
- A usage limit of the project model's provider holds the card until the
  reset.
- The settings page shows the picker and saves it; a card without a model
  shows the project's model. Screenshots of both.
- `docs/WORKERS.md` ("Before each worker turn, the board resolves one
  model") and the project settings table in `docs/configuration.md` name the
  new step.

## Non-goals

- The models of the checks and of the prompt gate (they keep their roles).
- Rules per card kind.
- No change to the backlog card's 409 on `/tasks/:id/model`.
