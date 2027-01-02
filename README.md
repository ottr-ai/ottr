<p align="center">
  <img alt="Ottr banner" src=".github/assets/banner.png" width="100%"/>
</p>

<h1 align="center">Ottr, the task tracker for Oh My Pi</h1>

<p align="center">A local kanban board that runs omp coding agents on your git projects.</p>

<p align="center"><a href="#install">Install</a>&ensp;·&ensp;<a href="#quick-start">Quick start</a>&ensp;·&ensp;<a href="docs/how-it-works.md">Documentation</a>&ensp;·&ensp;<a href="https://github.com/ottr-ai/ottr/releases">Releases</a></p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"/></a>
  <a href="https://bun.sh"><img alt="Runtime: Bun" src="https://img.shields.io/badge/runtime-Bun-000000?logo=bun&logoColor=white"/></a>
  <a href="https://react.dev"><img alt="React version" src="https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=white"/></a>
  <a href="https://www.typescriptlang.org"><img alt="TypeScript version" src="https://img.shields.io/badge/TypeScript-7-3178c6?logo=typescript&logoColor=white"/></a>
  <a href="https://github.com/ottr-ai/ottr"><img alt="Repo" src="https://img.shields.io/badge/repo-ottr--ai%2Fottr-181717?logo=github"/></a>
</p>

You type a task in plain language. Ottr gives it a git worktree, runs the agent in it, checks the result, and merges through a per-project queue. Ottr enforces the process, and your project's `AGENTS.md` enforces quality. Everything runs on your machine. The board binds `127.0.0.1` by default.

Ottr is mainly built with Ottr itself.

<p align="center">
  <img alt="The Ottr board: tasks move from Todo through In progress and Merging to Done" src=".github/assets/screenshot.png" width="100%"/>
</p>

## Install

Requirements: Windows 10/11 or Linux, with [Bun](https://bun.sh) ≥ 1.4.4, git, and `omp` on `PATH`. The Docker Compose stack needs Docker Engine ≥ 28.0 and Docker Compose ≥ 2.20.0. Engine 28.0 gives the worker containers writable cgroups. On an older engine, remove the `security_opt: [writable-cgroups=true]` line from your compose copy. The run limits then stay off ([Run limits](docs/WORKERS.md#run-limits)). [Requirements](docs/install.md#requirements) has the details.

[docs/install.md](docs/install.md) has every full variant: Windows PowerShell, the Alate provisioning block, the agent-db seed, and the Podman notes.

omp 19.8.14 can encrypt host credentials through the OS vault. Containers cannot decrypt that host snapshot.
For an encrypted source, use an [empty credential snapshot](docs/install.md#after-the-first-start) and sign in inside the stack.

### Docker Compose, latest release

The compose file and the image come from the same GitHub release tag. The image is public, so the pull needs no login. Run the seed line before `up`. On a first install the snapshot does not exist, so `up` makes Docker create a directory for the missing bind source, and the entry script refuses that directory.

```sh
mkdir -p ottr && cd ottr
TAG=$(curl -fsSL https://api.github.com/repos/ottr-ai/ottr/releases/latest | sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p')
curl -fsSLo docker-compose.yml "https://raw.githubusercontent.com/ottr-ai/ottr/$TAG/docker-compose.yml"
export OTTR_IMAGE=ghcr.io/ottr-ai/ottr:$TAG             # the image of the same release
export OTTR_WORKER_TOKEN=$(openssl rand -hex 32)   # server-to-worker auth
export OTTR_OAUTH_DIR=~/.omp/oauth                 # provider sign-ins, read-only
mkdir -p "$OTTR_OAUTH_DIR"                         # Podman refuses a missing mount source
export OTTR_AGENT_DB=~/.omp/ottr-agent.db          # the stack's own omp auth db
# Seed it once with a consistent copy of the host db. Never mount the live file.
[ -e "$OTTR_AGENT_DB" ] || bun -e 'new (require("bun:sqlite").Database)(process.argv[1], { readonly: true }).run("VACUUM INTO ?", [process.argv[2]])' ~/.omp/agent/agent.db "$OTTR_AGENT_DB"
docker compose pull
docker compose up -d --no-build
```

### From source

This variant builds the image on your machine. Run the seed line before `up`, for the same first-install reason as above. The Alate steps are in [docs/install.md](docs/install.md#from-source-main-branch).

```sh
git clone git@github.com:ottr-ai/ottr.git ottr
cd ottr
export OTTR_WORKER_TOKEN=$(openssl rand -hex 32)   # server-to-worker auth
export OTTR_OAUTH_DIR=~/.omp/oauth                 # provider sign-ins, read-only
mkdir -p "$OTTR_OAUTH_DIR"                         # Podman refuses a missing mount source
export OTTR_AGENT_DB=~/.omp/ottr-agent.db          # the stack's own omp auth db
# Seed it once with a consistent copy of the host db. Never mount the live file.
[ -e "$OTTR_AGENT_DB" ] || bun -e 'new (require("bun:sqlite").Database)(process.argv[1], { readonly: true }).run("VACUUM INTO ?", [process.argv[2]])' ~/.omp/agent/agent.db "$OTTR_AGENT_DB"
docker compose build
docker compose up -d
```

### Podman

Podman runs the stack too. The compose provider, log driver and Windows path notes are under [Podman](docs/install.md#podman) in docs/install.md.

### Bare metal

No Docker needed.

```sh
git clone git@github.com:ottr-ai/ottr.git ottr
cd ottr
bun install
bun start
```

Open <http://127.0.0.1:4747>.

## Quick start

1. Open the board: <http://127.0.0.1:8080> with Docker Compose, <http://127.0.0.1:4747> on bare metal. When you also run the Alate dashboard, open it on a different hostname from the board (for example <http://localhost:4570>), because browsers send a host's cookies to every port on that host.
2. **Add project** opens one wizard: Source, Automation, Runners, Project, and Rules. In Source, select **New** or **Git URL** (`https://…`, `git@host:…`, `ssh://host[:port]/…`). **Next** and **Back** retain your drafts. Before **Finish**, **Cancel**, the close button, or Escape discard those drafts without a project or clone.
3. **Finish** creates or clones the project, prepares `.tasks/` and `.worktrees/`, and saves the settings you explicitly change. It then starts a rules interview card if needed. For a project without `AGENTS.md`, the card writes the file with you. An existing project's **Open setup** still offers **Finish later**.
4. Type a task in plain language. The card waits in **Todo** for a free slot: 20 total runs, no per-project cap by default (`OMP_TRACKER_MAX_TOTAL`).
5. **In progress**: Ottr creates `.worktrees/<id>` on branch `ott/<id>-<slug>` and runs `omp -p` in it. The agent finishes with the `report_outcome` tool.
6. **Merging**: a second turn rebases, re-runs the project's checks, and integrates the work. **Done** shows the report.

[How a task moves](docs/how-it-works.md#how-a-task-moves) covers the full column list, research cards, backlog drafts, the second-model check, and the review and release workflows.

A card can show short video clips next to its screenshots. A video does not replace a required screenshot.
See [Video proof](docs/development.md#video-proof) for report fields, limits, and the host playback check.

The Done lane's Inbox keeps research reports that need a decision.
Use **Sweep inbox** to review proposed actions in one batch.
**Apply selected** clears approved reports and files editable proposal cards for open steps.
No action applies before your click.
See the [inbox sweep specification](docs/specs/inbox-sweep.md).

The project menu's **Done by topic** item opens a separate page with every done and cancelled card of the project.
The page groups the cards by topic, from A to Z, then **No topic** and **Cancelled**.
Each group shows 20 cards at a time. The search uses the board search rule, and a card opens its drawer over the page.
See the [Done by topic specification](docs/specs/done-by-topic.md).

Use **Search settings** to find a setting by label, key, or description on the current settings page.
For example, `firecracker` finds the microVM setting.

The agent overview keeps model quotas separate from external service balances and usage windows.
External service sources are internal server configuration, not a user setting.
The default source list is empty.
An approved one-time read uses an [isolated operator container](docs/specs/service-quotas-acceptance.md#operator-command).
Only that container receives `PIXELLAB_API_TOKEN`. Never provision it in the shared server or worker environment.
The helper shares no mounts or PID namespace with the server and runs no healthcheck or task.
The operator controls the trusted image and Docker host, including retained container metadata.
Recurring source activation remains disabled and requires separate approval.
See the [service quota specification](docs/specs/service-quotas.md) for the integration boundary.

## How it works

| Stage | What happens |
| --- | --- |
| Work turn | Ottr creates `.worktrees/<id>` on branch `ott/<id>-<slug>` and runs `omp -p` in it. The agent finishes with the `report_outcome` tool. |
| Merge turn | A second turn rebases, re-runs the project's checks, and integrates the work. One merge turn runs per project at a time. With **Finished cards per merge turn** above 1, it also carries the finished cards behind it. |
| Review | A read-only card runs the full verification, mutation tests, a security audit and a UI/UX check, and files its findings as task cards. |
| Release | **Create release** runs the review since the last tag, tags the reviewed commit and creates the GitHub release. |

Ottr checks the main ref after each work turn. It restores an on-card move or holds
the project's merges for a user decision. A merge turn's own fast-forward and the
operator's "Trust this tip" action lift the hold without a rewind. See the
[main guard specification](docs/specs/work-turn-main-guard.md).

Heavy gates serialize on one per-host gate slot. A turn takes the slot with the `gate_slot`
tool before a full test suite or a mutation run and releases it after. A mutation run always
takes the whole gate; full-suite runs share the gate up to the suite-slot setting (default 1,
so one suite at a time; `POST /api/gate-slot/settings` sets it). While another gate holds the
slot, the tool reports the queue position; when a turn's wait budget is spent, the card joins
the board queue for the slot and restarts by itself when the slot frees — it never parks for
the operator over host load. A merge turn gets the slot only for a head that contains the
current origin tip: the board fetches the pinned origin before it grants, answers a stale
head with a rebase ask (the card keeps its queue place), and grants through a fetch or git
fault so the gate never stops merges for a network problem. See the
[gate slot specification](docs/specs/full-suite-slot.md).

A card that must read another project's committed files calls the `read_project_tree` tool.
The board archives that project at `main` or at a commit, and the tool extracts the files
read-only under the turn's `TMPDIR`. The snapshot goes when the turn ends. See the
[project tree snapshot specification](docs/specs/project-tree-snapshot.md).

A fix card can carry a production check. After the image that holds the fix is live,
the supervisor runs the check each hour for 48 hours. When the symptom comes back, it
files a follow-up card. See the [production check specification](docs/specs/production-check.md).

[docs/how-it-works.md](docs/how-it-works.md) has the architecture, the task life cycle and the diagrams.

## Learn more

- [Install and setup](docs/install.md): requirements, every install path, the first-start steps, and Alate provisioning.
- [Configuration](docs/configuration.md): every setting with its default, remote access, and card edit conflicts.
- [HTTP API for limited keys](docs/api.md): how an agent or a script reads, files and steers cards without the admin login.
- [GitHub tokens](docs/github-tokens.md): the board token, the read-only token for turns, Enterprise hosts, and the GitHub App.
- [Development](docs/development.md): the checks, the tests, CI, UI development, and the screenshot proofs.
- [How Ottr works](docs/how-it-works.md): the architecture, the path of a task, and the task life cycle, with Mermaid diagrams.
- [docs/specs/task-lifecycle.md](docs/specs/task-lifecycle.md): current task stages, states, cancellation latch, transitions, and writer guards.
- [docs/notifications.md](docs/notifications.md): the four alert classes, the 10-minute completion digest, device settings, project mutes, presence and retraction.
- [docs/WORKERS.md](docs/WORKERS.md): the Docker Compose stack, with its topology, updates, env settings and fleet memory.
- [docs/OPERATIONS.md](docs/OPERATIONS.md): how to run one host, what "board up" means, the board-down runbook, restore, and the incident template.
- [docs/ARCH-REVIEWS.md](docs/ARCH-REVIEWS.md): the **Review due** feature.
- [docs/adr/](docs/adr/README.md): the decision log. An ADR records a decision that is hard to reverse, surprising to a new reader, and a real trade-off.
- [SECURITY.md](SECURITY.md): how to report a vulnerability.

## Contribute

Run Ottr on your own projects and check the result against [docs/development.md](docs/development.md). To change Ottr itself, start with [CONTRIBUTING.md](CONTRIBUTING.md). The project follows its [code of conduct](CODE_OF_CONDUCT.md), and [ACCESSIBILITY.md](ACCESSIBILITY.md) states the accessibility commitment. Report a vulnerability per [SECURITY.md](SECURITY.md).

## Built with Ottr

Did you build a project with Ottr? Add this badge to its README:

```html
<p align="center">
  <a href="https://github.com/ottr-ai/ottr"><img src="https://raw.githubusercontent.com/ottr-ai/ottr/main/.github/assets/built-with-ottr.png" alt="Built with Ottr"></a>
</p>
```

## License

[MIT](LICENSE)
