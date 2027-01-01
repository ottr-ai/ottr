# Optional package mirror (npm, Maven) for the compose stack

Status: proposed (OTTR-1406). Owner: the Ottr repo. Compose profile: `mirror`.

A turn of any project fetches public packages (npm, Maven) through one local
mirror when the operator turns the `mirror` profile on. A public registry that
is slow, down, or answers HTTP 429 does not stop a turn when the mirror holds
the package. With the profile off, nothing changes: the compose config and the
turn behavior are byte-identical to today.

## Measured demand (2026-12-04)

Two per-turn samples, both measured on this host against the real services.
The observed turn frequency and the day totals built from them follow in
'Daily demand' below:

**npm** — one cold `bun install --frozen-lockfile` of the ottr checkout, fresh
cache, isolated HOME, served through a local Verdaccio 7.1.3 whose `http` log
counts every registry request:

| Measure | Value |
|---|---|
| Packages installed | 343 |
| Registry requests, client side | 1011 logged GETs (343 tarballs + ~663 packuments + ~5 readiness probes): ~1006 requests for the install itself |
| Upstream fetches the mirror made | 343 tarball fetches from the uplink (metadata fetches are not itemized at this log level) |
| Bytes stored by the mirror | 312,260,798 (~312 MB compressed cache) |
| Extracted `node_modules` | 588,878,089 bytes (~590 MB) |
| Wall time, warm network | 10 s |

**Maven** — one Gradle 8.14.2 `copyDeps` resolve of `junit:junit:4.13.2`
(JUnit + its Hamcrest transitive closure: 3 POMs, 2 JARs), served through the
pinned Reposilite 3.6.8 JAR with the tracked `central` configuration:

| Measure | Value |
|---|---|
| Client→mirror artifact requests | 5 (3 POMs + 2 JARs, per Gradle's `--info` download log) |
| Artifacts stored by the mirror | 5 files under `repositories/central/` |
| Bytes stored by the mirror | 459,361 bytes (the `repositories/` tree) |
| Maven Central requests the mirror made | 5 (one per stored artifact; checksums not requested on this path) |
| Artifacts delivered to the build | `junit-4.13.2.jar`, `hamcrest-core-1.3.jar` copied into `libs/` |
| Wall time | 5 s |

A real Android gate resolves hundreds of artifacts, not two — the per-request
shape scales linearly with the artifact count, and the host acceptance script
re-measures both registries per run (scenario S5) plus the clipshelf cold and
warm gate fetches (scenario S4, needs the clipshelf checkout on the host).

### Daily demand (measured 2026-12-04)

The two tables above hold per-turn samples. This section holds the observed
turn frequency and the daily totals built from them. Every number below is a
measurement on this host on 2026-12-04: real turn records, a real npm install
behind a request-logging proxy, and a real Maven resolve through the pinned
Reposilite with the tracked `central` configuration.

Observed turn frequency:

| Measure | Value |
|---|---|
| Observed turns per day | 47.5 |
| Observed work turns per day | 28.9 |
| Observed merge turns per day | 18.6 |

Source: the board store of this project, from the snapshot this host kept
before the store moved to the server. The snapshot holds 1473 turns over 31
days (2026-09-26 to 2026-10-26): 897 work turns and 576 merge turns. The
median day holds 38 turns, the busiest day 171, the quietest day 4.

A cross-check agrees: `origin/main` gained 1439 commits in the 30 days to
2026-12-04, about 48 per day. So the turn rate of the snapshot window holds
through today. The worker of this project keeps its own log: 1111 of the 1172
task sessions started between 2026-11-20 and 2026-12-04 name this checkout as
their main workspace, so this container carries this project's turns.

Every work turn runs `bun install --frozen-lockfile` as a gate, and merge
turns run the gates again. So this project starts 28.9 to 47.5 npm installs
per day.

Per-turn registry traffic, measured with this repo's lockfile (343 packages)
behind a proxy that logs every request and forwards to `registry.npmjs.org`:

| Measure | Cold install (empty cache) | Warm install (cache complete) |
|---|---|---|
| Client requests per install | 343 (all tarballs) | 0 |
| Upstream body MB per install | 164.5 | 0 |
| Wall time | 10.4 s | 12 ms |

With a complete `bun.lock` and `--frozen-lockfile`, bun resolves nothing and
sends no request at all. The Verdaccio sample above records the
re-resolution mode, whose packument traffic the frozen-lockfile gate path
does not pay.

Daily totals for npm, from the measured frequency and the per-turn table:

| Measure | Value |
|---|---|
| Client requests per day, warm day | 0 |
| Client requests per day, all-cold bound | 16,300 (47.5 turns × 343 requests) |
| Upstream MB per day, warm day | 0 |
| Upstream MB per day, all-cold bound | 7,800 (47.5 turns × 164.5 MB) |

A warm day is the operating point: the turn-home cache persists across turns,
so a day with no lockfile change and no cache eviction sends no request
(measured warm rate). Each new package version in a lockfile adds one request
and its bytes once, and the mirror then serves it from storage. The all-cold
bound covers a day of full fills.

**Maven** — one cold resolve of the Maven Central part of a real Android
app's dependency set, served through the pinned Reposilite 3.6.8 with the
tracked `central` configuration. The reference app is TeamNewPipe/NewPipe at
its 2026-12-04 HEAD. It declares 63 dependencies. 25 of them live on Maven
Central (12 AAR libraries, 13 plain jars); they resolve a 323-request graph
and 24 AAR requests. The 38 Google-Maven and JitPack coordinates stay direct
(the wiring keeps their repositories in place), and their lookups at the
mirror are 404 probes that the configuration negative-caches:

| Measure | Cold gate (empty caches) | Warm gate (caches complete) |
|---|---|---|
| Maven client requests per gate | 347 | 0 |
| Maven upstream body MB per gate | 43.0 | 0 |
| Wall time | 28 s | 2 s |

With warm local caches and no lockfile change, a Gradle or Maven gate sends no
request at all.

Daily totals for Maven, from the measured merge-turn rate and the per-gate
table:

| Measure | Value |
|---|---|
| Maven gates per day, ceiling | 18.6 |
| Maven client requests per day, warm day | 0 |
| Maven client requests per day, all-cold bound | 6,450 (18.6 gates × 347 requests) |
| Maven upstream MB per day, warm day | 0 |
| Maven upstream MB per day, all-cold bound | 800 (18.6 gates × 43.0 MB) |

A Maven gate runs on a merge turn of the Android project. This board
measured 18.6 merge turns per day; that measured rate is the ceiling for one
gate per merge turn, and it bounds the daily Maven totals above. The host
acceptance script measures the per-gate numbers on every run (scenario S4 and
S5), and a first fill adds the whole working set once.

The other bun projects add npm demand in proportion to their own turn rates,
with the same daily derivation. Their lockfile sizes appear in the paragraph
below.

Operator-provided demand for the other projects (2026-12-01): lockfile entries
ottr 415, velvarr 327, alate 212 (bun) plus 243 (npm), ottr-cloud 73; Python
pins 36 (clipshelf) and 8 (asset-forge). On-disk caches today:
`/turn-homes/clipshelf/home/.gradle` 8.4 GB, per-project turn caches 22 MB to
2.9 GB, the bun install cache 1.4 GB (two copies). The demand number that
matters is CLIP-182: Maven Central answered HTTP 429 for one pinned
Robolectric jar and blocked a merge gate for about 31 hours.

## Tool decision

Accepted, per the operator's recommendation and the research below:

- **Verdaccio 7.1.3** (MIT, npm pull-through cache). Small, mature, maintained.
- **Reposilite 3.6.9** (Apache-2.0, Maven-format proxy). One JAR, small memory.
- No PyPI mirror: 44 pins do not justify a third service; the uv and pip caches
  cover them. Revisit when a project's Python fetches hit a public outage.

Rejected options, each with its reason:

| Option | Reason |
|---|---|
| JFrog Artifactory OSS | Proxies only Maven/Gradle/Ivy/SBT/Generic; npm and PyPI need a paid edition. |
| Sonatype Nexus Repository CE | Not open source; stops above 40,000 components or 100,000 requests/day; from 3.97.0 requires Sonatype telemetry. One cold ottr install is ~800 requests, so turns would hit the cap. |
| Pulp (GPL-2.0) | Needs API, content and worker processes plus PostgreSQL; its npm and Maven plugins are young. |
| openartifact, nexspence (AGPL-3.0, created 2026-04) | Too young for a build-critical service. |
| A MITM HTTPS proxy for npm | Widens the turn env proxy surface (`HTTPS_PROXY`) to every provider call; rejected for the credential exposure. |

## Architecture

Two services behind the `mirror` profile, plus two support services, all in
`docker-compose.yml`, all on the compose `default` network that the server and
the workers already join, no published host ports, no credentials for reads.

```
worker turn ── npm/bun ──► registry.npmjs.org  (hosts-pinned ──► verdaccio:443, TLS)
merge turn ── npm/bun ───► registry.npmjs.org  (server hosts-pinned, boot-trust gated)
worker/merge ─ Gradle ───► http://reposilite:8080/central   (init script, mirror first)
worker/merge ─ Maven ────► http://reposilite:8080/central   (settings.xml, mirrorOf central)
verdaccio  ── upstream ──► https://registry.npmjs.org  (its own container, unpinned)
reposilite ── upstream ──► https://repo.maven.apache.org/maven2/
```

### npm and bun: the mirror is transparent

Measured on this host (fake registry, npm 11.19.0, bun 1.4.5): when a client
is pointed at a mirror through `NPM_CONFIG_REGISTRY` or `npm_config_registry`,
**both clients record the mirror's URL in the lockfile** (`resolved` in
`package-lock.json`, the package URL in `bun.lock`). No client-side config
keeps the public URL while fetching from a different host. A lockfile that
records `http://verdaccio:4873/...` breaks every install outside the compose
network, so registry-env wiring is rejected.

Instead the clients keep the public hostname, and the mirror answers it:

1. A turn-start wiring step probes `verdaccio:443` (TCP connect, 750 ms).
2. When the probe passes and the mirror CA exists, it writes a managed block
   into the container's `/etc/hosts`, pinning `registry.npmjs.org` to the
   verdaccio container's current IP, and sets `NODE_EXTRA_CA_CERTS` on the
   turn's env (bun honors it for `bun install` since 1.1.22; npm runs on node).
   Verified on this host: bun and node trust the mirror CA through
   `NODE_EXTRA_CA_CERTS`, and reject without it.
3. Verdaccio serves TLS on 443 with a certificate for `registry.npmjs.org`
   signed by the mirror CA (SAN `DNS:registry.npmjs.org`).
4. Verdaccio derives the packument `dist.tarball` URL from the request's Host
   header (verified locally on 7.1.3: `Host: registry.npmjs.org` yields
   `http://registry.npmjs.org/...tgz`). Clients therefore save today's exact
   public URLs. `bun.lock` stores no URLs at all for default-registry installs
   (verified against this repo's `bun.lock`: zero matches).

Result: lockfiles stay byte-identical to a no-mirror install, integrity hashes
travel with them, and the mirror serves the bytes.

Trust for the pinned name reaches every consumer that needs it:

- The pin is written on **worker containers** at every turn, and on the
  **server container** by the merge-turn wiring under a boot-trust gate.
  The gate answers a measured fact: bun loads its trust store once at
  process boot, so a daemon that booted without the mirror CA cannot pick
  it up mid-flight — a pin against it would break the daemon's own registry
  fetches (the omp watch). The compose server therefore boots with
  `NODE_EXTRA_CA_CERTS` naming the mirror CA path
  (`<OTTR_DATA_DIR>/_mirror/ca.pem`), and waits for the `mirror-certs`
  one-off when the `mirror` profile runs (`required: false`, so a stack
  without the profile boots as today; a missing file is a boot warning only,
  verified on bun 1.4.5: the process starts and keeps the public roots; every
  omp the server spawns gets an env without the name, because omp 19.1.1
  exits at start on a missing path, OTTR-1507). The
  merge-turn wiring pins only when the daemon's env names exactly that CA
  path AND the CA file still matches the bytes the daemon snapshotted at
  boot (`snapshotBootMirrorCa` runs at `src/mirror.ts` module evaluation —
  before any importer's body, so no server statement or dispatch precedes
  it — and first capture wins: no later call can adopt bytes written
  after process start): a CA rotation that skipped
  the server restart keeps today's direct npm path — the gate checks the
  certificate the daemon actually trusts, not just the path (the runbook's
  rotation step now restarts the server). The wiring re-checks the same
  bytes at the hosts write (`trustedCaBytes`), so a rotation landing inside
  the npm probe await refuses the pin at the write instead of after it. A
  daemon that booted without the
  mirror CA keeps today's direct npm path, with Gradle and Maven still
  wired. While a pin exists, the daemon's own registry fetches go through
  verdaccio with the CA it booted trusting. The merge preparation registers
  its pin claim before the wiring writes the pin, and strips the pin again
  when the last merge turn on the container ends, so between merges the
  daemon resolves the public registry directly; a wiring failure after the
  npm write strips the pin with the preparation's release, and a server
  crash cannot leave a stale pin, because Docker regenerates `/etc/hosts`
  at container start.
- The wiring installs the mirror CA as a managed block in the container's
  system CA bundle (`/etc/ssl/certs/ca-certificates.crt`), so bun and every
  other OpenSSL consumer inside worker turns and pinned merge turns trust
  the pinned name.
- The turn's env gets `NODE_EXTRA_CA_CERTS` pointing at a per-turn CA copy the
  wiring writes under the turn home (`<home>/.ottr-mirror/ca.pem`, created by
  the root daemon and handed to the turn uid). A turn could swap its own copy,
  which reaches only that turn's own fetches; the pin and the source CA are
  re-derived from root-owned state at every turn start.
- A turn env that already carries a foreign `NODE_EXTRA_CA_CERTS` is never
  replaced: the wiring writes one per-turn PEM file
  (`<home>/.ottr-mirror/ca.pem`) that holds the mirror CA plus the foreign
  CA material (a file, or the regular files of one directory) and points the
  env at that file. omp reads `NODE_EXTRA_CA_CERTS` with `fs.readFileSync`,
  so the value must be a regular file — a directory throws `EISDIR` there
  (OTTR-1508). If the foreign value names nothing readable, the mirror stays
  off for npm instead of leaving clients with less trust than before.
- A work turn never carries the server's `NODE_EXTRA_CA_CERTS` path
  (OTTR-1531): the board drops a path value from the server env before it
  sends the worker run request, and the worker drops a path that its own
  filesystem lacks before the wiring runs. An inline PEM value stays. So a
  foreign value on a worker comes only from the worker container env.

The added CA signs only the `registry.npmjs.org` server certificate, so no
other TLS call in the turn (providers, GitHub) changes identity. The pinned
name is only `registry.npmjs.org`; no other host resolves to the mirror.

### Maven and Gradle: classic mirror wiring

Reposilite serves one proxied repository `central`
(`https://repo.maven.apache.org/maven2/`) at `http://reposilite:8080/central`
over plain HTTP inside the compose network. No credentials for reads; deploy
ends are not reachable (no tokens exist on this host).

- **Gradle**: the wiring writes the init script at
  `$GRADLE_USER_HOME/init.d/zz-ottr-mirror.gradle` (default
  `<home>/.gradle/init.d/`, and the merge turns point `GRADLE_USER_HOME` at
  the runtime merge home), marker-managed, when the probe passes and no
  foreign `init.d` script exists. The script adds
  `maven { url 'http://reposilite:8080/central'; allowInsecureProtocol = true }`
  first to the buildscript, project and plugin (`beforeSettings`) repositories
  — the opt-in flag is what lets modern Gradle consume the plain-HTTP mirror.
  Project repositories stay in place, so artifacts the mirror lacks (e.g.
  Google Maven) resolve as today, and a dead mirror degrades to a fast
  connect-refusal and fall-through. Directories and files the wiring creates
  are handed to the turn uid, so Gradle can create its caches beside the
  script.
- **Maven**: the wiring writes `<home>/.m2/settings.xml` (marker-managed)
  only when the name is free; an alate-provisioned `settings.xml` with
  private-repo config always wins, and the operator adds the mirror block to
  their data-repo file themselves. The mirror maps `central` only
  (`<mirrorOf>central</mirrorOf>`), so other repositories stay direct.

Gradle and Maven have no lockfile that records repository URLs, so no URL can
leak into tracked files on this path.

Every write the wiring makes under a turn home is symlink-refusing, and its
walk is fd-anchored: each path component is pinned through the previous
component's directory fd (`/proc/self/fd/<parent>/<name>`, `O_NOFOLLOW` on
every open), so the wiring reads each name exactly once and a link swapped in
mid-wiring cannot point the root daemon's write or delete at another path
(OTTR-1640; a planted link still refuses the wiring). A foreign file
occupying a managed name — including
our filename without our marker — is never rewritten or deleted. The
ownership handover to the turn uid runs on the held file descriptor
(`fchown`), never on the path, so a link swapped in after the write cannot
redirect a chown outside the home. Opens carry `O_NONBLOCK` and a
regular-file check, so a planted FIFO fails the wiring instead of blocking
the daemon.

### Probe, wiring, fallback

One helper (`src/mirror.ts`) runs at turn start on the machine that spawns the
turn. On the worker container it wires npm/bun, Gradle and Maven. On the
server container it runs for merge turns: it wires npm/bun only when the
daemon's env names the mirror CA path (the boot-trust gate above), and it
always wires Gradle and Maven. On the merge path it runs after
`prepareMergeHome`, which replaces `HOME` and links `.gradle` into the merge
state dir: the wiring targets the trusted gradle state dir directly
(`mergeGradleHome`) and the effective home's `.m2`, so merge-turn Gradle and
Maven read the same mirror config a work turn does.

| Client | Probe passes | Probe fails (mirror down at turn start) |
|---|---|---|
| npm, bun (worker containers) | hosts pin + worker system-bundle block + turn CA copy (`NODE_EXTRA_CA_CERTS`, merged with any foreign value) | pin and bundle block stripped; a foreign env value is never touched; installs behave exactly as today |
| npm, bun (server container, merge turns) | boot-trust gate passes: hosts pin + server system-bundle block + turn CA copy (`NODE_EXTRA_CA_CERTS`, merged with the daemon's foreign value); pin stripped when the last merge ends | gate passes: pin and bundle block stripped (mirror down at turn start); gate fails or the daemon runs from source: npm unwired, today's direct path |
| Gradle | init script written (worker and merge turns) | our marker-managed init script deleted; projects use their own repositories as today |
| Maven | settings.xml written (only if the name is free) | our file deleted only if we wrote it |

Fallback semantics, per client:

- **npm/bun**: no mid-flight fallback exists in either client. A turn that
  starts while the mirror is up keeps the mirror for its whole lifetime; if the
  mirror dies mid-turn, that install fails where it would have succeeded
  today. Mitigations: the services run `restart: unless-stopped` with
  healthchecks, so a crashed container returns in seconds; the operator turns
  the profile off to disable the mirror entirely. This is stated as the
  residual; it is tested as scenario S2 (turn starts after the mirror stopped:
  installs pass through the public registry).
- **Gradle**: graceful by construction. The init script adds the mirror as the
  first repository of a list that still contains the project's repositories; a
  dead mirror yields a fast connect-refusal, and resolution falls through to
  the next repository, exactly like an unreachable repo in a project's list.
- **Maven**: `mirrorOf central` only. With the mirror down at turn start, no
  settings.xml exists and behavior is today's. Mid-turn death fails `central`
  fetches until the next turn (same residual as npm).

Probe cost: two probe calls per turn start. Each call resolves the service
name with a timeout cap (`probeTimeoutMs`, default 750 ms, so a resolver that
answers NXDOMAIN slowly cannot stall a turn start) and then one TCP connect:
sub-millisecond on the compose network. When the default probe finds a service
absent, the result is cached per process for 60 seconds, so a stack with the
profile off skips both lookups after the first turn and the test suite does
not pay the resolver's NXDOMAIN latency per fixture. Positive results are
never cached: a wired turn re-resolves verdaccio's IP every turn, so a
recreated container re-pins within one turn. Injected probes (tests) bypass
the cache.

### Services

| Service | Image (pinned) | Notes |
|---|---|---|
| `verdaccio` | `verdaccio/verdaccio:7.2.0@sha256:246ec50392b5c89f78fd1b8670d047d264ee1ea392963b1b970309e57ece8b5a` | TLS 443, cert from `mirror-tls` volume; storage on `mirror-npm-data`; config `docker/mirror/verdaccio.yaml`; publish impossible (no auth users, `max_users: -1`, `publish: $authenticated`); web UI off. |
| `reposilite` | `dzikoysk/reposilite:3.6.9@sha256:324bf49d9ef869230469a5302d0474dfd4f1cc8481802fdb2e88990a0e76f22a` | HTTP 8080; data on `mirror-maven-data`; config `docker/mirror/reposilite.cdn` (repository `central`, proxied `https://repo.maven.apache.org/maven2/`, store enabled); JVM heap capped via `JAVA_OPTS`. |
| `mirror-certs` | `${OTTR_IMAGE:-ottr-worker:local}` | One-off in the `mirror` profile, `restart: "no"`: generates the CA and the `registry.npmjs.org` server certificate into `mirror-tls`, and copies the CA into `<OTTR_DATA_DIR>/_mirror/ca.pem`. CA key is generated in `/tmp` and discarded. Pattern follows `buildkit-certs`. |
| `mirror-janitor` | same verdaccio image | Enforces the size cap (below). |

The CA file lives on the `ottr-data` volume (mounted by the server and every
worker) so no unconditional mount appears in the compose file: with the
profile off the file simply does not exist and no probe passes. The one
unconditional entry is the server's `NODE_EXTRA_CA_CERTS` env name: it must
sit in the daemon's boot env for the boot-trust gate (above), and a missing
file is a boot warning only. The worker boot sweep (`closeRootProjectDirs`)
changes only the dirs of projects with a turn home under `/turn-homes`, so
it does not change `/data/_mirror`. `mirror-certs` owns `/data/_mirror` as
`root:projectTurnUid("_mirror").gid` mode 0750 on every run. The file is
`root:<gid> 0444`: no turn uid can traverse the dir, the root daemons read
it, and a worker restart cannot break npm TLS. A project named `_mirror`
would share the dir with the CA: do not register a project with that name.

Wire order: `verdaccio` and `reposilite` depend on
`mirror-certs: service_completed_successfully`, like `buildkit` on
`buildkit-certs`. The server depends on the same one-off with
`required: false`, so a mirror stack boots the daemon after the CA file
exists and a non-mirror stack skips the dependency.

## Budgets

- Memory limits: `OTTR_VERDACCIO_MEM_LIMIT` default `1g`,
  `OTTR_REPOSILITE_MEM_LIMIT` default `1g` (JVM heap via
  `JAVA_OPTS=-Xmx512m`), `OTTR_MIRROR_JANITOR_MEM_LIMIT` default `256m`.
  The acceptance script reports the measured usage of each container.
- Disk caps, enforced by `mirror-janitor` (LRU by mtime, every 6 hours, down to
  80% of the cap when exceeded):
  - npm cache (`mirror-npm-data`): `OTTR_MIRROR_NPM_MAX_MB`, default `10240`.
  - Maven cache (`mirror-maven-data`): `OTTR_MIRROR_MAVEN_MAX_MB`, default
    `20480` (clipshelf's Gradle cache holds 8.4 GB today).
- Cleanup rule: the janitor deletes the oldest-mtime files in each cache
  volume until the volume sits at or below 80% of its cap, then exits until
  the next interval. Deletion is restricted to registry artifacts by
  extension allowlists — npm: `.tgz` only; Maven: `.jar`, `.war`, `.aar`,
  `.pom`, `.module`, `.asc`, `.md5`, `.sha1`, `.sha256`, `.sha512` — so
  `reposilite.db`, metadata, hidden and control files are structurally out of
  reach (they are not re-fetchable). Cached artifacts are re-fetchable, so
  their deletion is safe; a file deleted under a concurrent download fails
  that one fetch and the client retries through its normal path.

## Trust model

- **Integrity stays where it is.** Lockfile hashes (npm, bun) and Gradle
  dependency verification are unchanged and remain the trust anchor. The
  mirror is a cache, not a source of truth: it re-serves upstream bytes under
  the same names, and every hash a client checks is the hash the public
  registry published. A mirror that tampers with bytes fails the client's
  hash check.
- The mirror CA is scoped: it signs only the `registry.npmjs.org` server
  certificate. The source CA dir is sweep-proof (`root:<hashed gid> 0750` on
  `ottr-data`, re-asserted by `mirror-certs` and by every turn's wiring), so
  no turn uid can read or replace it; the per-turn copy under the turn home is
  uid-owned, and a turn that swaps its own copy reaches only its own fetches —
  the pin and the source are re-derived from root-owned state at every turn
  start.
- npm traffic to the mirror is TLS-protected end to end (the pinned host +
  added CA). Reposilite speaks plain HTTP inside the compose bridge: an
  attacker already on the bridge could feed Maven artifacts whose hashes are
  checked only where a project enables Gradle verification metadata. Named as
  a residual; the alternative (a JVM truststore per project JDK) costs more
  than it protects on a private bridge.
- No hosted (private) packages: both services run proxy-only. Verdaccio
  cannot authenticate publishers (no users, registration disabled); Reposilite
  gets no tokens. No registry credential ever reaches a turn through this
  card; data-repo mirror configs (npmrc, settings.xml with `${env.*}` tokens)
  keep working and win over the mirror where they exist.
- The 7-day release-age gate (`--minimum-release-age`) is a client-side rule
  and is not affected by which host serves the bytes.

## Non-goals

- PyPI, Docker image pull-through, private package hosting.
- The 7-day release-age rule at the mirror.
- The merge-turn build cache (separate card).
- No new npm dependency in Ottr. No wording change in `src/prompts.ts`. No
  schema change. No change to `Dockerfile.worker`.
- microVM work turns: guests have their own network namespace and cannot reach
  compose services; their fetches stay on the public registries.
- Hosted-mode boards: the probe fails (no `verdaccio` in DNS), so the wiring
  no-ops there by construction.

## Acceptance checks

1. **Fails before the change**: with the profile on and the public registry
   host unreachable from the client, a second install of a fixture npm project
   and a second resolve of a fixture Gradle project pass from the mirror.
   Implemented as `scripts/package-mirror-acceptance.ts` (host, needs a Docker
   engine): S1 warms the mirror, then recreates verdaccio with a dead upstream
   proxy so only cached bytes can answer; the fixture installs pass, and both
   lockfiles hold no mirror hostname. Before this card the script fails (the
   `mirror` profile does not exist).
2. **Profile off, byte-identical**: `docker compose -f docker-compose.yml
   config` with the profile off equals the same command on `origin/main`'s
   compose file (script scenario S0). The turn env is untouched by
   construction: the wiring adds env only after a passing probe. The one
   always-on addition is the server's `NODE_EXTRA_CA_CERTS` name for the
   boot-trust gate; with the profile off the named file does not exist, bun
   prints one boot warning and keeps the public roots (verified on 1.4.5).
3. **Profile on, mirror stopped** (script scenario S2): `compose stop
   verdaccio reposilite`, then the fixture installs pass through the public
   registry, because the probe fails and the wiring removes its pins and
   files.
4. **No mirror URL in lockfiles** (script scenario S1): grep
   `package-lock.json` and `bun.lock` of the fixture after a mirror install:
   no `verdaccio`, no mirror host; npm `resolved` URLs equal
   `https://registry.npmjs.org/...`.
5. **Measured numbers in the ready report**: container memory
   (`docker stats --no-stream`, scenario S3), the per-registry demand sample
   (requests and stored bytes for the fixture installs and resolves, scenario
   S5) and the cold/warm clipshelf Android gate fetch times (scenario S4,
   needs the clipshelf checkout on the host; parameterized, skipped with a
   printed reason when absent).
6. In-suite tests (`src/mirror.test.ts`) cover, against real listeners and a
   real temp turn home: pin written and removed, system-bundle block written
   and removed, the per-turn CA copy and the foreign-value merge directory,
   gradle/maven files written and removed with marker checks (a foreign file
   under a managed name is never touched), planted-symlink refusal for writes
   and deletes, `GRADLE_USER_HOME` honored, the CA-dir hardening to the
   sweep-proof shape, foreign provisioned files respected, idempotence, and
   probe-down no-op.

## Detailed Implementation Plan

- `docker-compose.yml`: services `verdaccio`, `reposilite`, `mirror-certs`,
  `mirror-janitor` (all `profiles: [mirror]`), top-level volumes
  `mirror-tls`, `mirror-npm-data`, `mirror-maven-data`. The always-on
  `server` service gains only the `NODE_EXTRA_CA_CERTS` name (the mirror CA
  path, for the boot-trust gate) and a `required: false` wait on
  `mirror-certs`.
- `docker/mirror/verdaccio.yaml`, `docker/mirror/reposilite.cdn`: service
  configs, tracked, validated against the real service binaries before the
  commit (verdaccio via `bunx verdaccio@7.1.3`, reposilite via the 3.6.8
  release JAR with `java -jar`).
- `scripts/mirror-janitor.mjs`: node stdlib LRU cleanup, run by the janitor
  service.
- `src/mirror.ts`: probe + wiring helper; called from the worker run path
  (`src/workers.ts`, after the turn home is prepared) and the server-local
  merge path (`src/mergeTurnUid.ts`, `prepareLocalMerge`).
- `src/mirror.test.ts`: the in-suite coverage above.
- `scripts/package-mirror-acceptance.ts`: host acceptance script, scenarios
  S0-S4.
- `docs/WORKERS.md`: runbook under "Package mirrors" (enable, disable,
  verify, rotate the mirror CA, janitor caps).

## Risks

- Compose renders inactive-profile services/volumes differently across Docker
  and Podman versions. S0 proves the host's behavior; if a renderer shows the
  new blocks while inactive, the mirror block moves to a
  `docker-compose.mirror.yml` overlay and the runbook names the extra `-f`.
- A stale hosts pin (mirror recreated between a probe and a fetch) fails that
  fetch; the next turn re-pins. Compose DNS names are stable per container;
  recreations are rare.
- The janitor's mtime-based LRU can delete a package mid-download; the client
  retries and the mirror re-fetches. Capped volumes make this rare.
- Maven-over-HTTP on the bridge is a named residual (trust model).
