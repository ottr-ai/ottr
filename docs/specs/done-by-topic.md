# Done by topic: a separate page for each project

Card: OTTR-908. Status: implemented.

## Goal

Each project gets a separate page that shows its settled cards (done and cancelled), grouped by the `topic` field of the card. The Done column does not change: it shows the newest cards first and has no tools in its head (commit 10ccd3a, 2026-11-13). The page does not put a "By topic" switch back into the column.

## Facts from the code

- `/api/state` ships all open cards, but only some settled cards: the newest `DONE_PAGE` (20) of each project, plus the settled cards that the Done window pins (unread cards and starred cards that are not cancelled, OTTR-965). Older cards come from `GET /api/projects/:project/done?page=N`.
- "Settled" means `stage === "done" || cancelledAt !== null`.
- The landing time of a card is `cancelledAt ?? doneAt ?? updatedAt` (`newestLanded` in `src/types.ts`).
- The board search is `matchesQuery` in `src/ui/queue.ts`: a case-insensitive contains match on `id` and on `sessionTitle || title`. Its parameter is the structural `SearchRow` type (`sessionTitle: string | null`), which a board card and a `DoneTopicRow` both meet.
- The board hides settled retro cards with `onBoard` in `src/ui/queue.ts`.
- The card drawer already opens a card that is not in `state.tasks` (commit 25c72ba6, `docs/specs/slim-state.md`): `openTask(id, project)` selects it, and the app fetches it from the detail route `GET /api/projects/:project/tasks/:id` (`taskCardFromDetail`). The page reuses this path and adds no card endpoint.
- `project.doneTotal` also counts settled retro cards. The page count uses the fetched rows.

## Behavior

### Server

`GET /api/projects/:project/done/topics`

- Auth is the same as for the other `/api/projects/:project/...` GET routes.
- An unknown project returns 404 `{ error: "unknown project" }`. A gitless project returns 409 `{ error: "init a git repository first" }`.
- The response is `DoneTopicsResponse` = `{ rows: DoneTopicRow[] }` (`src/types.ts`). It holds one row for each settled card that `onBoard` keeps, with no paging and no cap. Settled retro cards are not in the list.
- `DoneTopicRow` = `{ id, title, sessionTitle, topic, landedAt, cancelled }`.
  - `sessionTitle` is the shown name of the card, `string | null`. The server fills it with `frozenTitleFrom`, as the card build does, but the type keeps the null of the card contract. Every consumer falls back to `title` on null or an empty string.
  - `landedAt` = `cancelledAt ?? doneAt ?? updatedAt`.
  - `cancelled` = `cancelledAt !== null`.
- The server builds the rows from the store list. It does not build full board cards.

### Route

- `/projects/<project>/done` opens the page. Its view string is `done/<project>` (`DONE_VIEW` and `doneSub` in `src/ui/route.ts`), in the same pattern as `settings/<project>`.
- `/projects/<project>/done/tasks/<id>` opens the page with the drawer of card `<id>` open (`doneTaskPath`).
- `readPath` and `viewPath` decode and encode each segment one time. A project named `done` keeps its board path `/projects/done`.
- Hosted mode shows the page in the same way.

### Entry point

- The overflow menu of the project head (`#project-more`) has a "Done by topic" item. The item is a real `<a href="/projects/<p>/done">`: a plain click navigates in the app, and a middle click opens a new tab.
- A gitless project does not show the item.
- The page head shows the project name, a "Back to board" link (`<a>` to `/projects/<p>`), a search field and a count.

### Groups

- Group key = `topic.trim().toLowerCase()`.
- Row order everywhere on the page: `landedAt` descending, then card id descending. The id compare is numeric-aware, so `OTTR-100` comes before `OTTR-99`.
- Group label = the trimmed topic text of the first row of the group in that order.
- A row with a null or blank topic goes into the group "No topic".
- Each cancelled row goes into the group "Cancelled", whatever its topic. A cancelled row counts in no topic group.
- Order: topic groups A to Z by label, case-insensitive. "No topic" comes next, then "Cancelled" last. An empty special group does not show.
- The special groups use the keys `" NO_TOPIC"` and `" CANCELLED"`. A topic key is always trimmed and lowercase, so no topic can take these keys. A real topic named "No topic" or "Cancelled" stays its own topic group in the A-to-Z part.
- Starred cards have no special place. They show in their group as other cards do.
- `groupDoneTopics` in `src/ui/doneTopics.ts` is the pure grouping function.

### Group display

- Each group head is a `<button>` with a chevron, the label and the count. It has `aria-expanded`, and `aria-controls` points at the group body.
- All groups start collapsed.
- An open group shows its first 20 rows. A "Show more" button shows the next 20 and tells how many rows stay hidden.
- Each row is one line: card id, `sessionTitle || title`, and the landed date. A row is a link to the drawer path of the card.

### Search

- The page has one search field. It uses `matchesQuery` with the `SEARCH_APPLY_MS` delay of the board search.
- With a query that is not empty:
  - Groups with no match do not show.
  - Groups with a match open automatically.
  - Each group head shows `matching/total`.
  - "Show more" pages over the matching rows only.
- The page count shows the total rows. With a query, it shows `matching/total`.
- When the user clears the query, the groups go back to the open or collapsed state that the user set before the search.
- During a search, the user can collapse or expand a matching group. That click changes only the state for the search. It does not change the state that comes back when the query clears.

### Card drawer

- A click on a row opens the normal card drawer over the page. The URL becomes `/projects/<p>/done/tasks/<id>`.
- Close (X, Esc, backdrop) changes the URL back to `/projects/<p>/done` with `replaceState`.
- Back walks the history entries as on the board. After a row click, Back closes the drawer. After a direct load of a drawer path, Back leaves the page.
- The page keeps the open groups, the "Show more" counts, the search text and the scroll position while the drawer opens and closes.
- A direct load of `/projects/<p>/done/tasks/<id>` opens the page and that drawer. When the card is not in `state.tasks`, the existing detail fetch supplies it.
- An unknown id shows the same result as the board's unknown card path (the detail fetch error).

### Freshness

- The page fetches the rows when it opens.
- When the pushed board state shows a new settled card for the project (a new settled id, or a change of `project.doneTotal`), the page fetches the rows again.
- A new fetch keeps the open groups, the "Show more" counts, the search text and the scroll position.

### Empty, loading and error states

- A loading line shows until the first fetch settles.
- No rows: "No done cards yet."
- A query with no match: `No done cards match "<query>".`
- The first fetch fails: the page shows the error text and a "Retry" button.
- A later fetch fails: the page keeps the last rows and shows a short notice with "Retry".

### Layout and accessibility

- WCAG 2.1 AA (DESIGN.md "Accessibility"). All controls work with the keyboard, and the focus is visible.
- The page works at a 375 px wide viewport with no horizontal scroll.

## Acceptance checks

1. `bun run check` and `bun test` exit 0.
2. An endpoint test against a real `ProjectStore` with 45 settled non-retro cards (done and cancelled), 2 open cards and 1 settled retro card: `rows` has exactly 45 entries, `landedAt` and `cancelled` are correct, an unknown project returns 404, and a gitless project returns 409.
3. Grouping unit tests: case and space merge, the label of the newest card with the id tie-break, null and blank topics in "No topic", a cancelled card in "Cancelled" only, the group order, and a real topic "Cancelled" as a separate group.
4. Route tests: `readPath` and `viewPath` round-trip both page paths, also for a project named `done` and a name that needs percent-encoding.
5. UI tests: the menu link and its gitless hide, collapsed groups with counts, 20 rows plus "Show more" with 5 hidden in a group of 25, a search for an id, a row click that opens the drawer of a card outside `state.tasks` with the drawer URL and a close that keeps the group open, and a new fetch after a new settled card in the pushed state.
6. Screenshots of the page with one group open, and of the page with the drawer open.
7. A failed fetch shows the server's `{ error }` text (for example the gitless 409), on the first load and on a later fetch. The page reads its response through the shared `unwrap` helper in `src/ui/kit.tsx`.
8. `README.md` and `docs/how-it-works.md` describe the page and its menu item.

## Boundaries

- One project for each page. No view across all projects.
- Only the existing `topic` field groups cards. `parseTopicReport`, the `topic:` line and `backfillTopics` do not change.
- The search uses the board rule only: id and shown name.
- No time range filter. No server-side search or paging for this page.
- `/api/state` and the Done column do not change.
- No schema change and no new npm dependency.

## Non-goals

- A "By topic" or "By time" switch in the Done column, or a new control in the head of the Done column.
- Edit, rename or merge of topics from the page.
- Row actions other than the drawer (no bulk actions, no star toggle on the row).
- Model, cost or summary text in the rows.
- Settled retro cards on the page.

## Risks

- Payload size: the response holds one small row (about 150 bytes) for each settled card. At some hundreds of cards this stays below about 150 KB. A project with more than about 10 000 settled cards needs paging, which is a new task.
- The drawer change touches shared code (`openTask`, `closeDrawer` and the selected card in `App`). The UI tests cover the board drawer paths.
