# Limited API keys

A limited API key lets one agent, script or remote client use the board without the admin login. The decision record is [ADR 0019](../adr/0019-limited-api-keys-deny-by-default.md). The guide for a client is [docs/api.md](../api.md).

## Two separate worlds

- A limited key works only below `/api/v1/`, as `Authorization: Bearer ottr_...`. All other routes ignore this header. They keep their session, loopback and admin key rules.
- `/api/v1/` accepts only a limited key. A cookie, a loopback address or the admin key gives no right there.
- `src/apiV1.ts` holds the complete API. Its table `V1_ROUTES` names the method, path, level and handler of each route. A request without a row gets 404.
- The API has no streams. A client polls, so no connection stays open after a revoke.
- The API answers 404 in hosted mode and on the host address of the turns. Turns and worker runs never receive a key.

## Keys

A key has a name, a level, projects (a list, or `["*"]` for all), and an optional expiry. The board also stores the create time, the last use and the revoke time.

- The raw key is `ottr_` and 43 random characters, so a secret scanner can find it. The board shows it once and stores only its SHA-256 hash.
- The name has 1 to 80 characters on one line, without quotes. Thus a name cannot forge a line of text on a card.
- The table `api_keys` is in the global store. SQLite creates the table when it is absent. PostgreSQL has a numbered global step.
- The board holds the keys in memory. A create or a revoke changes one entry in memory and in the store. Nothing loads the full list again after the start.

## Levels

| Level | Rights |
|---|---|
| `read` | The cards, turns, logs, queue, test slot and quota of the selected projects |
| `write` | `read`, and also: file a card, reply to an agent, steer a card |
| `operate` | `write`, and also: stop, move, reorder, set dependencies, cancel, approve a merge |

No level gives access to settings, secrets, keys, users, sessions, project changes, project commands, env values, releases or host actions.

## Requests

1. The board reads the key one time and binds its rights to the request. A revoke, an expiry or a changed key applies from the next request. A request that already sends its body ends with the rights it had.
2. A valid key can send 240 requests in one minute. One address can make 60 failed attempts in 15 minutes. The two limits are separate, and both are separate from the login limit. Thus failed attempts never block a valid key or the login.
3. A body field that the route does not name is refused.

## Visibility

- Each answer is built from named fields. It never copies a card, a project or the board state.
- One function decides if the key can see a card id. All ids in an answer and in a request pass it. An answer leaves out a hidden id and gives the number of hidden ids.
- A hidden card or project answers exactly like one that does not exist: 404 `not_found`.
- The board writes some texts itself, for example a reason to wait or a question. Such a text can name a card of another project. The API replaces the complete text when it does.
- The API never passes on an error text of an inner function, because such a text can name another project.
- A parent must be a card of the same project.
- A new dependency list keeps each dependency that the key cannot see, hidden or without a card. If the card changed after the read, the edit answers 409 `conflict`.
- The board makes no key for `*` while a project has the name `*`.

The prompt, the summaries and the log are the card's own text. The API shows them as they are, also when an agent wrote the name of another project there.

## Replies

A key can answer only a question of the agent: its ask, or the `needs_you` of its report. `agentQuestion` is the positive list for this.

The settle of a turn stores the park reason in `turns.agent_ask` when the park is the agent's own. The board already marks such a park for the resume waits, and a guard that replaces the park drops the mark. If the board parks the card later, the reason of the card changes, and the two texts are no longer equal.

All other questions answer 403 `board_decision`, for each level: the work check, an approval, a lead, a stale turn, a release, a merge hold, the prompt gate. An accepted reply only queues its text. It never goes through the code that reads a reply as a decision. A release card accepts no merge approval.

Only work, interview and review cards take a reply or a steer. The board writes the prompts of the other kinds (for example retro, sweep, scout and validation). The runs of a retro and of the board check work on the host of the board, where no token limits them to one project. Thus the other kinds, a release card and the board check card answer 403 `board_decision`.

Cards that waited before this column existed have no mark. The user must answer these cards on the board.

## Attribution

The name of the key is part of the text, so no later step can lose it:

- A filed card ends with the line `Filed by API key "<name>".`
- A reply, a steer and the reason of a merge approval start with the line `From API key "<name>":`.
- Each other action writes one line into the card log.

## Turns

The agent of a card can read the committed files of each project (`read_project_tree`) and file cards in each project (`create_task`). A key for project A must not get data of project B through such an agent. Thus a text of a key that does not have all projects marks the card (`tasks.key_limited`). Such a text is a filed card, a reply, a steer or the reason of a merge approval. A move to Todo marks the card too, because the key starts a run with it. The text of such a card can come from outside, for example from an issue.

- The mark holds for the card and for each card that follows it, also in another project. `keyLimited` (`src/apiKeys.ts`) reads it along the parent links, so a card that follows needs no copy. Nothing removes it, because the session keeps the text.
- A run of such a card gets no shared board token. Its own run token takes that place, so each request names its card. `agentRefusal` (`src/app.ts`) then opens only the routes of its own project, and each card that the agent files follows its own card.
- A card that the board builds from the texts of other cards takes the mark when one of these cards has it. Most of these cards follow their source, so the parent link is sufficient. The others get the mark when the board writes the text:
  - the validation card of a marked lead, and the card of a sweep over a marked research card
  - a lead that gets the evidence of a marked validation run, and the question card about a marked lead
  - a batch card of retro proposals that gets an entry of a marked retro
  - the collecting card that gets the small findings of a marked card
  - the copy of a cancelled Dependabot card
- Three board texts quote many cards and take no mark. They leave out the texts of marked cards: the facts of a retro, the note of the duplicate gate, and the follow-up card of a production check.
- `read_project_tree` refuses each other project, also for a microVM turn. `sandbox_run` does the same. The answer does not tell if the other project exists.
- The work check, the review check and the retro of such a card work on the host of the board with read tools. Their read guard closes the checkouts and the data folders of all other projects.
- `sync_gate` refuses such a card, because each gate reads or writes files of other projects. For a card of `agent-data`, an admin must do this check.
- The retro of such a card files only into its own project. The board drops a proposal for another project and writes one line into the card log.
- A scout proposal follows the scout card. Thus the run of a marked card can send a scout verdict only when it is the run of that scout.
- The board tells such a card nothing about other projects. A finished dependency there shows its id, not its title. The production check reads only the own project. The status of the test slot hides the cards of other projects.
- All agents of a project read one memory. The run of such a card, and its retro, works without memory: omp starts with memory off and gets no memory token. The board also refuses `/hindsight` for a microVM token of such a card.
- A run that already works when the text arrives keeps its token. It does not get the text: the next turn gets it.
- The first mark, from a key or from the board, ends the session of the card, because the session can hold files of other projects (`tasks.fresh_session`). The next run starts a new session. It keeps the worktree, and its prompt holds the text of the card, the note about the lost session and the text of the key. A reply also brings the open question with its options, as the key saw them. The flag stays until a run that began without the old session reports its new session. A card that a limited key filed loses nothing.

The rule is the same for a key with two projects: the agent of a card works only in the project of the card.

## Settings page

An admin can create, list and revoke keys on the settings page (`/api/settings/api-keys`). The page shows the level and the projects in plain words. It warns that an `operate` key can approve merges.

## Limits of the protection

A key limits a cooperative agent and a remote client. It does not stop a program on the host that can use Docker or read the data of the board.

## Accepted limits

- **Open until card OTTR-1793 is merged:** the read guard of the work check, the review check and the retro has a hole. omp compares the complete path with the closed folders. A list such as `README.md;/workspace/B/x.ts` passes, and omp reads each file. Create no key for a program that you do not trust until that card is merged.
- A fresh session does not delete the old one. Its file stays in the data folder of the project, and the card keeps the texts that the old session wrote: its reports, its question, its log and its commits.
- When a key steers a card that runs, and that run then ends with a question, the answer of the user on the board does not repeat the question for the fresh session.
- The origin of a question is its exact text. An agent would have to ask in the exact words of a board message. The worst result is that a `write` key resumes the card. It never merges.
- Two turns of one project have the same system user, and a turn on the host of the board reaches the board without a login. There, an agent that wants to can leave its limits. This is the cooperative agent of the section above.
- No mark follows merged code. All later agents of project A read what an agent of A commits, also the agents of cards without the mark.
- No mark follows a title. The prompts of other cards of a project contain the titles of its cards.
- Because of these two limits, a write key is a decision of trust for the whole project. Give it only to a program that may change the code of this project.
- The agent of a marked card can learn that a card id of another project exists, when it names this id as a dependency or as the card to wait for.
- Stop and cancel need no body. The API does not read a body without a `Content-Type`.
- The tests of this API use the real browser handlers, but stubs for the cancel and the stop of a turn. The browser handlers behind `act()` have their own tests.

## Non-goals

- Keys in hosted mode. The table has a `tenant_id` column for a later change.
- Streams, images, pull request reviews and releases in `/api/v1/`.

## Acceptance checks

`src/apiV1.test.ts` has one case for each row of the table, for each level, and for a key of another project. It also searches each GET answer for a planted foreign id, title and secret. It tests each type of board question. It calls the routes outside `/api/v1/` and fails when one reads the `Authorization` header.
