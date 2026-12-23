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

## Gradle module store (OTTR-1530)

### Problem

Clipshelf's merge-turn rule (agent-data `projects/clipshelf/AGENTS.md`) sets
`GRADLE_RO_DEP_CACHE=/turn-homes/clipshelf/home/.gradle/caches` when
`modules-2` exists there. In the server, `/turn-homes` is container-local: no
volume holds it. Each server recreate (each deploy) thus deletes that cache,
and every merge downloads all Gradle modules again. From 2026-12-22 22:33 UTC,
9 Clipshelf merges parked for hours on Maven Central HTTP 429, for example for
`nativeruntime-dist-compat-1.0.20.jar`. Gradle resolves that jar from
`modules-2`, so the `xdg` seed above does not cover it.

### Choice

The seed store gets a second tree per project:
`<root>/<project>/gradle/modules-2`. It is a read-only Gradle dependency cache.
It sits on the same server-only `board-config` volume as the `xdg` tree, so it
survives a server recreate and no worker can write it (R5-1). Each merge turn
gets a copy and the environment variable `GRADLE_RO_DEP_CACHE`. No operator
step is necessary after a recreate.

Alternatives considered:

- Mount the workers' `turn-homes` volume into the server. Rejected: a work
  turn could then plant content in what a merge reads (docs/WORKERS.md R5-1).
- Keep the operator copy below the server's `/turn-homes`. Rejected: the next
  recreate deletes it.
- A file Maven repository plus a Gradle init script. Rejected: it changes the
  repository order of the project's build, and the task names
  `GRADLE_RO_DEP_CACHE`.
- A link from the merge home to the store. Rejected: the store sits below the
  board home, which the project uid cannot enter. A hard link cannot cross
  from the `board-config` volume to `/tmp`.

### Layout

`gradleStoreEntry(rel)` in `src/cacheSeeds.ts` classifies a path below
`modules-2`. The fill command and the merge copy use the same function.

- `files-2.1/<group>/<module>/<version>/<sha1>/<file>` is an artifact.
  `<sha1>` is the hex SHA-1 of the file bytes. Gradle writes it without
  leading zeros, so it has 1 to 40 lowercase hex characters.
- `metadata-2.<n>/<path>` is Gradle's binary metadata index.
- `*.lock` files and `gc.properties` are lock state. They never enter the
  store.
- Each other path is out of layout.

Clipshelf example:
`<root>/clipshelf/gradle/modules-2/files-2.1/org.robolectric/nativeruntime-dist-compat/1.0.20/bceced8728e7ea2e5e89bfebc710e2d09e9effaf/nativeruntime-dist-compat-1.0.20.jar`.

### Materialization (merge turns)

`seedGradleCache(root, project, target)` in `src/cacheSeeds.ts` runs in
`prepareLocalMerge` (`src/mergeTurnUid.ts`) after `seedMergeCache`. The target
is `<runtimeDir>/gradle-ro`. `runtimeDir` is the per-run directory that the
daemon owns with mode 0750 and the project gid.

- A missing `<root>/<project>/gradle` is no seed. Nothing happens, and the
  environment variable stays unset.
- The walk has the same `lstat` checks as the `xdg` walk: real directories and
  regular files only, owner uid 0 or the daemon's euid, no group or other
  write bit. In addition, each file must be an artifact or a metadata file,
  and each directory name must be a safe segment. A failed check throws an
  error that names the path, and the merge preparation fails.
- The copies stay owned by the daemon: directories mode 0755, files mode
  0444. The project uid can read them through the 0750 `runtimeDir`, but it
  cannot change them.
- When the copy holds one or more files, `GRADLE_RO_DEP_CACHE` is set to the
  target. The caller logs one line
  `cache seeds: <project>: gradle <files> files (<size>) from <root>`.
- The run release deletes `runtimeDir` and the copy with it.
- Each merge copies the full tree. For Clipshelf this is about 1.4 GB.

A merge that needs a module that the copy lacks resolves it from the
project's repositories into its per-run `GRADLE_USER_HOME`, as before.

### Fill command

`bun src/cacheSeedFetch.ts gradle --project <name> --from <caches dir> [--root <dir>] [--checksum-repo <url>]...`

`--from` names a directory that contains `modules-2`, for example a
project's `$HOME/.gradle/caches`. The source is not trusted. The walk uses
`lstat`, and refuses a link, a special file and each path out of layout.

For each artifact:

1. When the store holds a regular file at the same path and its SHA-1 equals
   the `<sha1>` segment, count it `present`. No request goes out.
2. Copy the source file to a temp file in the fill scratch directory
   `<root>/<project>/gradle-fill`. It is on the same volume, but outside the
   tree that a merge copies, so a merge never sees a temp file. The SHA-1 of
   the temp copy must equal the `<sha1>` segment (padded with zeros to 40
   characters). Else refuse the file: the source does not hold what its path
   says.
3. For each checksum repository in order, GET
   `<repo>/<group with / for .>/<module>/<version>/<file>.sha1`. The first
   whitespace-separated token must be 40 hex characters. When it equals the
   SHA-1, the file is verified. A 404, another status, a 429 (with its
   Retry-After time) or a different hash moves on to the next repository.
   Defaults: `https://repo1.maven.org/maven2`,
   `https://dl.google.com/dl/android/maven2`, `https://plugins.gradle.org/m2`.
4. A verified file gets mode 0444 and a rename onto its store path. Else the
   temp file is deleted, and the file is `refused` (a hash mismatch or no
   checksum) or `failed` (a network error or a 429 on each repository).

For each `metadata-2.<n>` directory of the source, the command copies the
regular files into a staging directory in `gradle-fill`. It skips lock files.
When each entry passes, two renames replace the store's directory of the same
name. When one entry fails, the store keeps its old metadata for that version.
Metadata has no published checksum (see Risks).

Directories are created with mode 0755. Output: one line for each refused or
failed file, then one summary line
`gradle <project>: <n> seeded, <n> present, <n> refused, <n> failed; metadata <names>`.
Exit 0 when no file is refused or failed, 1 when one is, 2 on a usage error.

On compose, fill from the workers' cache in a one-off container. Never mount
the workers' volume into the server:

    docker run --rm --entrypoint bun \
      -v ottr_turn-homes:/seed-src:ro -v ottr_board-config:/etc/ottr \
      "${OTTR_IMAGE:-ottr-worker:local}" /app/src/cacheSeedFetch.ts gradle \
      --project clipshelf --from /seed-src/clipshelf/home/.gradle/caches \
      --root /etc/ottr/home/.ottr/cache-seeds

Run it while no turn of the project runs. Then the source metadata does not
change during the copy, and no merge copies the store during the swap.

### A new dependency version

A work turn resolves a new version into the workers' cache. Run the fill
command again. It adds the new artifacts, counts the old ones `present`, and
replaces the metadata. Until then, a merge downloads the missing artifact from
the project's repositories, as before. Old versions stay in the store. The
operator removes them by hand.

### Risks

- Metadata has no published checksum. The fill command checks only its shape.
  Planted metadata can map a module to a different artifact. Gradle reads the
  artifacts of a read-only cache below that cache [assumption], and each
  artifact there passed the checksum check. Thus planted metadata can only
  select a published artifact or cause a download. Mitigation: the operator
  selects the source, and the fill runs outside the server.
- A merge that copies the store during a metadata swap can fail its
  preparation, because a directory moves away during the walk. Each
  preparation failure stops the merge before the child starts, and a later
  merge turn copies the complete store. A merge that copies during the artifact
  step gets fewer artifacts, and Gradle downloads the others.
- SHA-1 is the only checksum that the three repositories publish for each
  file. A chosen-prefix collision needs control of the published file, so it
  does not apply. A second preimage of SHA-1 is not practical.
- The copy costs disk and time on each merge (about 1.4 GB for Clipshelf).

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
- Gradle store (`src/cacheSeeds.test.ts`): `seedGradleCache` copies the layout
  with the exact paths and bytes, daemon owner and mode 0444; a missing store
  does nothing; a symlink, a group-writable file, a lock file and a file out of
  layout each throw with the path.
- Gradle store real child (`src/mergeTurnUid.test.ts`): `startRun()` of a local
  merge on a fresh board home with a filled store and no `/turn-homes` cache;
  the child sees `GRADLE_RO_DEP_CACHE`, reads the artifact below it, and cannot
  write it. A planted symlink in the store refuses the preparation, and no
  child starts.
- Gradle fill (`src/cacheSeedGradle.test.ts`) against a local `Bun.serve`
  repository: the exact GET URLs; a verified file lands with mode 0444; a
  published hash that differs, a source file whose bytes differ from its
  `<sha1>` segment and a symlink in the source are refused and land no file;
  a present file sends no request; a 429 falls through to the next repository;
  the metadata replaces the store's metadata and skips lock files; exit codes
  0, 1 and 2.

## Non-goals

No change to Clipshelf's tests, Gradle files or versions. No new dependency.
No seeding of work-turn caches. No automatic download at merge time.
