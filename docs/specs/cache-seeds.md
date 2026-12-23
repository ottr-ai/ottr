# Board cache seeds for merge turns (OTTR-1528)

## Problem

A merge turn starts with an empty Gradle home and an empty `XDG_CACHE_HOME`
(docs/specs/merge-android-tool-state.md, `src/mergeHome.ts`). Clipshelf's
Android unit tests resolve the Robolectric `android-all-instrumented` jars
through Gradle into `$XDG_CACHE_HOME/clipshelf/robolectric-all/<ids>` and skip
the resolve when the jars are already there (`seedRobolectricRepo` in
Clipshelf's `android/app/build.gradle`). Each merge must thus download about
300 MB from Maven Central. Since 2026-12-22 Maven Central answers HTTP 429 for
these jars (Retry-After 55800 s, measured 2026-12-23 06:41 UTC from a worker),
and every Clipshelf merge parks.

## Chosen path

A board-owned seed store on the server. The operator fills it once per artifact
version with a verified download. Each merge turn gets a copy of the store's
files in its fresh `XDG_CACHE_HOME` before the child starts. The merge's Gradle
run then finds the jars and sends no request for them.

The package mirror path (docs/specs/package-mirror.md) is not chosen: the
profile is optional, it is off on the live stack (no `reposilite` name
resolves from a worker on 2026-12-23), and its upstream is the same Maven
Central host that answers 429.

## Store

- Root: `cacheSeedRoot(home = boardOmpHome())` =
  `<home>/.ottr/cache-seeds`. On compose this is
  `/etc/ottr/home/.ottr/cache-seeds`: the server-only `board-config` volume,
  which survives container recreation and which no worker mounts (R5-1).
- Layout: `<root>/<project>/xdg/<relative path>`. Every file below `xdg/`
  lands at the same relative path below the merge run's `XDG_CACHE_HOME`.
- Clipshelf example:
  `<root>/clipshelf/xdg/clipshelf/robolectric-all/14-robolectric-10818077-i7_15-robolectric-12650502-i7/android-all-instrumented-14-robolectric-10818077-i7.jar`.

## Materialization (merge turns)

`seedMergeCache(root, project, xdgCache, ids)` in `src/cacheSeeds.ts` runs in
`prepareLocalMerge` (`src/mergeTurnUid.ts`) right after `prepareMergeHome`
creates the empty per-run `xdg-cache`, before the scratch hand-over
(`chownSync(scratch, ids.uid, ids.gid)`, OTTR-1509), the mirror wiring and the
child start.

- A missing `<root>/<project>/xdg` is no seed: nothing happens.
- The walk uses `lstat` only. Every store directory and file must be a real
  directory or a regular file, owned by uid 0 or the daemon's euid, with no
  group or other write bit. A symlink, a special file, a foreign owner or a
  writable entry throws an error that names the path. The merge preparation
  then fails, like every other preparation failure (the child never starts).
- A top-level `xdg/omp` entry throws: omp's own cache is never seeded.
- Each directory is created below `xdgCache` with mode 0700 and chowned to the
  project uid. Each file is copied with `COPYFILE_EXCL`, chowned to the project
  uid, and set to mode 0444. The chown and chmod calls resolve the path again.
  They are link-safe only because the scratch dir is still root-owned 0700 at
  that time: no uid process can enter it. The copy must stay before the
  scratch hand-over.
- The function returns `{ files, bytes }`. The caller logs one line
  `cache seeds: <project>: <files> files (<size>) from <root>` when files > 0.

Work turns are out of scope: their `XDG_CACHE_HOME` is the persistent
per-project cache (docs/specs/turn-caches.md), which keeps the jars after one
fetch, and a root write into that uid-owned tree would need link-safe writes.

## Seed command

`bun src/cacheSeedFetch.ts maven --project <name> --dir <relative dir> <group:artifact:version>...`

On compose: `docker compose exec server bun /app/src/cacheSeedFetch.ts maven --project clipshelf --dir clipshelf/robolectric-all/14-robolectric-10818077-i7_15-robolectric-12650502-i7 org.robolectric:android-all-instrumented:14-robolectric-10818077-i7 org.robolectric:android-all-instrumented:15-robolectric-12650502-i7`

For each coordinate:

1. Path `<group with / for .>/<artifact>/<version>/<artifact>-<version>.jar`.
2. Fetch `<path>.sha512` from the checksum repository (`--checksum-repo`,
   default `https://repo1.maven.org/maven2`). The first whitespace-separated
   token must be 128 hex characters. Any other answer fails the coordinate:
   an unverified jar never enters the store.
3. When the target file exists and its SHA-512 matches, print `present` and
   go on.
4. Fetch the jar from each download repository in order (`--repo`, repeatable;
   default `https://maven-central.storage-download.googleapis.com/maven2`, then
   `https://repo1.maven.org/maven2`). A 429 records the Retry-After time
   (seconds or HTTP date, as an ISO time) and tries the next repository. Each
   request has a 10-minute deadline.
5. The body goes to a temp file in the target dir. A SHA-512 mismatch deletes
   the temp file and tries the next repository. A match sets mode 0444 and
   renames the temp file to `<artifact>-<version>.jar`.

Directories are created with mode 0755. `--root <dir>` overrides the store root
(tests, non-compose hosts). Output: one line per coordinate (`seeded`,
`present`, or `failed` with each repository's status and its Retry-After time).
Exit 0 when every coordinate is present or seeded, 1 when one failed, 2 on a
usage error.

## A new Robolectric version

Clipshelf joins its `robolectricAllIds` with `_` into the directory name. When
a Clipshelf change edits that list, run the seed command with the new ids as
`--dir` and coordinates before the merge of that change. A merge without the
new seed downloads the jars from Maven Central as before. The old directory can
stay. The operator removes it by hand.

## Registry 429 park reasons

Clipshelf's merge-turn rule (agent-data `projects/clipshelf/AGENTS.md`, Hard
stop 4) owns the park reason. The agent-data card filed by OTTR-1528 changes it
to name the registry and the Retry-After time and to pass that time in
`resumeAfter`. The seed command prints the Retry-After time for each 429.

## Acceptance

- Unit tests (`src/cacheSeeds.test.ts`): a seeded store lands in a fresh
  xdg dir with the exact relative paths, bytes, mode 0444 and owner; a missing
  store does nothing; a symlink, a FIFO, a group-writable file and a top-level
  `omp` entry each throw with the path.
- Real-child test (`src/mergeTurnUid.test.ts`): `startRun()` of a local merge
  with a seeded fixture store; the child reads the jar at
  `$XDG_CACHE_HOME/<relative path>`, and cannot write it.
- Seed command tests (`src/cacheSeedFetch.test.ts`) against a local
  `Bun.serve` repository: the exact GET URLs (`.sha512` then the jar); a 429
  with Retry-After falls through to the next repository and the failure line
  names the ISO time; a checksum mismatch never lands a file; a present file
  with a matching hash sends no jar request; exit codes 0, 1 and 2.
- A Clipshelf `:app:testDebugUnitTest` run with the jars from a store
  materialized by `seedMergeCache`, Gradle `--offline`, and every JVM's HTTP and
  HTTPS proxy set to a closed port, passes.

## Non-goals

No change to Clipshelf's tests, Gradle files or versions. No new dependency.
No seeding of work-turn caches. No automatic download at merge time.
