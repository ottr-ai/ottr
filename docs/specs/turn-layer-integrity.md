# Turn layer integrity: no process writes the live agent layer (OTTR-1466)

Status: draft (OTTR-1466 work turn). Supersedes the sentence in
docs/specs/agent-layer-switch.md that lets a turn write "into its own layer
home"; that sentence stays only for a layer a run privately owns (a copy).

## Incident (2026-12-18, AGEN-113)

A work turn of the agent-data project wrote nine skills and
`.agents/.skill-lock.json` into the live board-home layer
(`/etc/ottr/home/.alate/layers/e0cc40d6c430-1`). Its log names that path as
`HOME`. The merge-turn guard (`trustedMergeSource`) refused the card's merge
at 23:55 because the configuration source had become writable and
non-daemon-owned. The operator repaired the layer from the data repo commit.

## Findings (current tree, verified by reading the code)

1. Every omp process pins `HOME` to a live layer directory at spawn
   (`resolveLayerPin` in src/runner.ts, `pinnedAgentLayer` in src/layers.ts).
2. Worker-dispatched turns copy the pinned layer per project before the uid
   drop (`ensureLayerCopy`, src/turnUid.ts): the turn uid owns a private copy
   and cannot reach the shared layer. This boundary is sound and tested.
3. Local (board-side) runs have no copy: `startLocalRun` assigns the pinned
   layer directory straight into `HOME` (src/runner.ts, the
   `layerEnv` assignment). Every local run — work turns on a worker-less
   board, retro, board check, release review, release command — writes its
   `~/.agents`, its skill installs and its lock files into the live board
   layer. The agent-layer-switch spec even sanctioned this ("a turn may
   write new files into its own layer home").
4. The agent-data ready gate (sync install gate) runs its install child with
   `HOME = process.env.HOME` of the server (src/app.ts, the sync-gate route;
   the same pattern in the post-merge gates, src/turn.ts). On a deployment
   whose server `HOME` resolves into an agent layer — the incident log's
   `HOME` — a work card's gate installs branch bytes straight into the live
   layer.
5. Merge turns are already safe: `prepareLocalMerge` copies the trusted
   configuration into a private runtime home behind `trustedMergeSource`.

The exact dispatcher that produced the incident's uid/home pair is not
reproducible from this tree; every current uid-drop path copies the layer or
fails closed. The fixes below close the class on all remaining paths.

## Change

### 1. Local runs get a private per-run layer copy

`startLocalRun` copies the pinned layer into the run's scratch dir before the
spawn and points `HOME` and `PI_CODING_AGENT_DIR` at the copy:

- New `copyAgentLayer(layerDir: string, dest: string): Promise<string>` in
  src/turnUid.ts (where the worker's copy machinery and its entry filter
  live). On Linux, a GNU `cp` child process copies, because a layer has about
  25,000 entries and `cpSync` stopped the server for 3 to 13 s. Elsewhere, and
  when `cp` fails, the async `cp` of Node copies. Symlinks stay as they are (the shared state
  links keep naming the flat home, and a relative link stays inside the copy),
  no ownership change (the copy is the daemon's), destination mode 0700.
- The server works while a copy or a walk runs, so a cancel or a credit stop
  can arrive before the run has a handle. The run then ends at its start and
  settles like any killed run (`endUnwantedStart` in src/turn.ts, and the end of
  `startCheckRun`).
- New exported seam `localRunLayerHome(layerDir: string | null, scratch:
  string): Promise<string | null>` in src/runner.ts: a null layer returns null (flat
  fallback unchanged); a layer returns `copyAgentLayer(layerDir,
  join(scratch, "layer-home"))`. `startLocalRun` calls it after the scratch
  exists and assigns the result to `base.HOME` and
  `base.PI_CODING_AGENT_DIR` for non-merge runs.
- Merge runs keep `prepareMergeHome`; they never take this path.
- The run settle already removes the scratch, so the copy dies with the run.
- Per-run cost: one layer copy (about 355 MB on the reference stack) per
  local run. Reuse across runs is a non-goal for this card.

### 2. Gate homes refuse layer-resolved targets

New `assertFlatGateHome(home: string): void` in src/syncGate.ts: resolve the
realpath; when any ancestor component is `.alate`, throw with an error that
names the path and the rule ("a gate installs only into a flat home, never
into an agent layer"). Call it:

- in the sync-gate route target construction (src/app.ts,
  `home: process.env.HOME`), so a layer-resolved server `HOME` refuses the
  gate before any child spawns, and
- in `runPostMergeGates` wiring (src/turn.ts, the same `process.env.HOME`
  pattern).

A refusal lands in the gate record as the run's error, and the supervisor
item below surfaces the condition as a host fault.

### 3. Supervisor checks the live layers

New `checkLayerIntegrity(home: string, daemonUid: number): LayerIntegrity`
in src/hostFaults.ts. For the layer `<home>/.alate/current` resolves to
(`resolveAgentLayer` for the shape check):

- every entry below the layer must be owned by `daemonUid` and must not be
  group- or other-writable; violations are findings; a symbolic link's mode
  is exempt, because Linux reports mode 0777 for every symbolic link
  (OTTR-1632), so only a link's owner is checked;
- when the layer carries alate's installed record
  (`.alate/installed.json`), every file under `.agents` on disk must appear
  in the record; files absent from the record are findings (the incident's
  plant);
- every recorded file whose mtime postdates the record file's mtime is an
  in-place modification finding (AGEN-146: the overwrite kept root
  ownership and mode 644, so only the mtime betrays it). The record's
  hashes cannot anchor this directly: measured on the reference stack, a
  deterministic third of the recorded entries (baselines,
  plugin-refreshed files) never matches the record's plain file bytes,
  because alate hashes the install source, not the installed copy. So the
  check computes the plain sha256 and stays silent when the mtime still
  sits at the install (the expected divergence), and reports the fault
  when the mtime moved after the install unless the bytes still match the
  recorded hash;
- a missing or unreadable record is one finding of its own;
- the walk caps at 50 findings and reports the cap.

Measured precision: both reference layers of this deployment (3188 and
1583 recorded entries, agreement 0.674 and 0.497 against plain file
bytes) yield zero findings; every recorded file's mtime sits at or before
the record's, so an in-place overwrite is the only producer of the
content finding. A writer that also resets the mtime defeats this
signal; that residual is documented, not solved.

Wiring:

- the server's `serverHostChecks` (src/server.ts) runs the check for the
  board home (`boardOmpHome()`) and the shared home (`homedir()`); findings
  map to `HostFault` entries with kind `layer-integrity` and the board shows
  them in the host-fault bell and state frame;
- the worker's host-fault report (`fetchHostFaults`, served on POST
  `/hostfaults`) carries the same check for the worker's own home, so remote
  worker deployments get the shared-home check through the supervisor's
  worker poll.

## Acceptance

1. Red-before, real second uid (root-gated, the canaryTurn test pattern): a
   fixture live layer, a second-uid child that receives the run home the
   local-run seam resolves and writes `~/.agents/skills/x`; the live layer
   stays byte-identical. The test fails before the local-run copy (the seam
   then hands out the live layer itself) and passes after.
2. Red-before gate guard: `runSyncGate` with a layer-shaped `target.home`
   must refuse and leave the layer unchanged. Fails before the guard (the
   install lands in the layer), passes after.
3. Integrity check: a fixture layer with a foreign-uid entry, a
   group-writable entry, and an extra `.agents` file catches all three; a
   healthy root-owned layer with a record catches nothing. Additionally: a
   recorded file overwritten in place after the install (mtime moved past
   the record, ownership and mode kept) is a content finding; an
   install-time file whose recorded hash never matched the plain bytes
   reports nothing.
4. docs/WORKERS.md R5-1 names the boundary and the tests.

## Non-goals

- Changing the worker per-project layer copy (`ensureLayerCopy`).
- Changing the merge-turn private home (`prepareMergeHome`).
- Alate's record format or hash recipe; alate-side enforcement (ALAT cards).
- The agent-data ready-gate rule that asks a turn to install branch versions
  into HOME: with this card, that install lands in a private per-run copy.
  If the rule should still change (for example to install into the flat
  twin only), that is an agent-data card.
