# HTTP API for limited keys

This API lets an agent or a script use the board with a limited key. The rules behind it are in [docs/specs/api-keys.md](specs/api-keys.md).

## Start

1. Open **Settings**, then **API keys**.
2. Create a key with a name, a level and projects. Copy the key. The board shows it only once.
3. Send a first request:

```sh
curl -H "Authorization: Bearer $OTTR_KEY" http://localhost:4747/api/v1/key
```

```json
{ "apiVersion": "1", "name": "Hermes", "level": "write", "projects": ["ottr"] }
```

`projects` is `["*"]` for a key with all projects. `apiVersion` changes when a change breaks a client. A new field does not change it, so ignore fields that you do not know.

Use HTTPS when the board is not on your computer. Send the key only in the header. All times are epoch milliseconds.

## Read

These routes need the level `read`.

| Request | Answer |
|---|---|
| `GET /api/v1/key` | The API version and the rights of the key |
| `GET /api/v1/cards` | `{ "cards": [...] }`: the open cards. `?project=<name>` selects one project |
| `GET /api/v1/projects/:project/cards/:id` | One card, also when it is done or cancelled |
| `GET /api/v1/projects/:project/cards/:id/log` | `{ "lines": [...] }`: the end of the log. `?tail=N` selects 1 to 5000 lines, the default is 200 |
| `GET /api/v1/queue` | The turns, the queue, the test slot and the quota |

A card in the list has these fields: `id`, `project`, `title`, `stage`, `state`, `priority`, `model`, `dependsOn`, `hiddenDependsOn`, `needsReason`, `updatedAt`.

- `stage` is `backlog`, `todo`, `in_progress`, `merging` or `done`.
- `state` is `idle`, `queued`, `preparing`, `running`, `needs_you` or `cancelled`.
- `hiddenDependsOn` is the number of dependencies that the key cannot see.

One card also has `parent` (`{ id, project }` or null), `hiddenParent`, `prompt`, `summary`, `questions` and `turns`. A question has `question`, `multi` and `options` (`label`, `description`). A turn has `kind`, `startedAt`, `endedAt`, `outcome` and `summary`.

The log answer reads at most the last 256 KiB of the log. A log is free text of the agents. The API returns it as it is, so it can name cards that the key cannot see.

The queue answer:

```json
{
  "turns": { "used": 2, "max": 3 },
  "queue": { "cards": [{ "id": "OTTR-12", "project": "ottr" }], "hidden": 1 },
  "testSlot": {
    "slots": 1,
    "holders": { "cards": [{ "id": "OTTR-9", "project": "ottr", "class": "suite", "since": 1750000000000 }], "hidden": 0 },
    "waiting": { "cards": [], "hidden": 0 }
  },
  "quota": {
    "checkedAt": 1750000000000,
    "limits": [{ "provider": "zai", "label": "5 hours", "window": "5h", "usedPct": 40, "resetsAt": 1750003600000 }]
  }
}
```

The queue is sorted by the time of queueing. A hold or a waiting merge can change which card starts next. `max` is null when the board has no limit. `quota` is null before the first check.

## Write

Send the body as JSON with `Content-Type: application/json`. A field that is not in the table is refused. An action answers `{ "ok": true }`.

| Level | Request | Body |
|---|---|---|
| `write` | `POST /api/v1/projects/:project/cards` | `prompt`; optional `parent` (card id), `dependsOn` (card ids), `backlog` (true or false) |
| `write` | `POST /api/v1/projects/:project/cards/:id/reply` | `text` |
| `write` | `POST /api/v1/projects/:project/cards/:id/steer` | `text` |
| `operate` | `POST /api/v1/projects/:project/cards/:id/stop` | none |
| `operate` | `POST /api/v1/projects/:project/cards/:id/move` | `to`: `"todo"` or `"backlog"` |
| `operate` | `POST /api/v1/projects/:project/cards/:id/reorder` | `before`: the id of a queued card of the same project, or null for the end of the queue |
| `operate` | `POST /api/v1/projects/:project/cards/:id/depends-on` | `dependsOn`: the new list of card ids |
| `operate` | `POST /api/v1/projects/:project/cards/:id/cancel` | none |
| `operate` | `POST /api/v1/projects/:project/cards/:id/approve` | `reason` |

- **File a card**: `parent` must be a card of the same project. The answer is 201 with `{ "id", "project" }`. Without `backlog`, the card starts when a slot is free.
- **Reply**: works only when an agent asked the question. A question of the board answers `board_decision`.
- **Steer**: works on a queued or running card. The agent gets the text with its next turn. Cards that the board writes for itself answer `board_decision`, for example a release, a retro or a board check.
- **The agent of your card**: when your key does not have all projects, the agent of a card that you file, answer, steer or move to Todo works only in the project of this card. It cannot read other projects or file cards there. The same holds for each card that follows it, and for each card that the board builds from its text.
- **Trust**: a `write` key is a decision of trust for the whole project. Give it only to a program that may change the code of this project. All later agents of the project read the code that the agent of your card commits. They can also read the title of your card.
- **Programs that you do not trust**: until card OTTR-1804 is merged, create no key for such a program. A check run on the host of the board can still read files outside the project.
- **No memory**: this agent works without the memory of the project.
- **Fresh session**: the first text of your key on a card that somebody else filed starts a new session. The agent keeps the files and the text of the card, and it gets your answer together with its open question. It does not know the earlier conversation.
- **Cancel**: answers `conflict` when the card has unsaved files. Only the user can delete them.
- **Approve**: merges a card although the work check found blockers.

```sh
curl -H "Authorization: Bearer $OTTR_KEY" -H "Content-Type: application/json" \
  -d '{"prompt":"Fix the login error","backlog":true}' \
  http://localhost:4747/api/v1/projects/ottr/cards
```

## Errors

An error answers `{ "error": { "code", "message" } }`. Use the code. The message can change.

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_request` | The body or a parameter is not valid |
| 401 | `missing_key` | The request has no `Authorization` header |
| 401 | `invalid_scheme` | The scheme is not `Bearer` |
| 401 | `unknown_key` | The board does not know the key |
| 401 | `revoked_key` | The key is revoked |
| 401 | `expired_key` | The key is expired |
| 403 | `level_required` | The key needs a higher level |
| 403 | `board_decision` | Only the user can decide this on the board |
| 404 | `not_found` | The route, project or card does not exist, or the key cannot see it |
| 409 | `conflict` | The state of the card does not allow the action now |
| 429 | `rate_limited` | Wait for the seconds in the `Retry-After` header |
| 500 | `internal_error` | The board failed. The board log has the cause |
