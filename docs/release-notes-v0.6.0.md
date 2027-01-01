# v0.6.0 release notes (corrected)

This file holds the corrected planned release notes for the v0.6.0 release card
(OTTR-1534). The release card's notes field is the source of truth for what
publishes. Paste this text into that field with the card drawer's notes edit
before the release runs.

Corrections come from card OTTR-1543:
- The PR-review highlight described the shipped default backwards. The default
  keeps manual posting (`prReviewManualPost: true`, `src/store.ts:168`).
- The review filed two new features as bug fixes.
- Five bug fixes fix bugs in features new in this release.
- The old notes missed eight user-facing changes.

## Highlights

- Adding a project now walks you through a guided wizard with a chance to cancel, and Settings includes quick search to filter options.
- When a provider hits its usage limit, work continues on a model from the configured fallback chain and resumes automatically when the limit resets.
- A new "Done by topic" page groups completed and cancelled cards so you can browse a project's past work.
- PR reviews can post finished drafts automatically (opt-in), and can request changes on GitHub when a review has blocking findings (opt-in).
- Settings now explain what each model role does, keep your fallback chains when you save, and can route review checks to another provider's model.

## New features

- Questions can mix choice and free-text fields, and every choice answer can carry an optional note included with actions like sending a card back.
- In hosted mode, the top bar shows your credit balance and clearly says when work has stopped, linking to the account page for a top-up.
- Retro rule proposals are grouped into one weekly card per project for review.
- After a failed release, you can plan a patch release that reuses the failed release's notes even without new user-facing changes.
- After a worker image roll, each project runs a canary turn automatically, and a failed canary rolls the update back.
- The worker image adds the Kiro provider, new OpenAI Codex models, and extra model-discovery and editing capabilities.
- The board files code-scanning alerts one card per rule, with opt-in auto-start, and a running card holds its rule against duplicate cards, including when its last alert closes on an earlier tick.
- From a completed card you can draft a backlog card carrying its outcome and a link back; cancelled cards don't offer this.
- Adding a task shows a placeholder card in Todo while it's created, and restores your draft with an error if creation fails.
- Card lineage now shows descendants as a navigable tree with open counts and hold links.
- Project icons accept ICO files alongside PNG, JPEG, GIF and WebP.
- Notifications now alert you to provider sign-in, agent setup and provisioning failures, with completion alerts grouped into restart-safe digests.
- Review runs reuse each project's saved mutation-testing results, speeding up later reviews.
- Full-suite and mutation runs share one gate slot per host, and waiting cards keep their queue position and show as waiting.
- A gate-slot wait past its budget hands the card back to the board queue.
- When the verified base advances, a merge can rebase and retry automatically instead of needing a manual restart.
- Release commands can use configured local-only files in their scratch environment, and projects can run an optional post-release command or push changes to the target branch.
- Cards can read a read-only snapshot of another project's committed files.
- A parked card can wait for a set date or for another card to finish, and the board resumes it then.
- You can move a parked card back to Todo and edit which cards it depends on.
- A release card that gains late commits reviews them as a delta round before it publishes, and an interrupted round resumes where it stopped.
- A posted PR review stays open until its pull request merges or closes, and a thread counts as resolved only when GitHub confirms it.
- An optional Docker Compose profile adds local npm and Maven caches, so a slow or rate-limited registry no longer stops a turn when the cache holds the package.
- Turns still start when the optional mirror's certificate is missing.
- The inbox sweep proposes one decision per pinned research card, and you apply selected decisions in the drawer.
- Fix cards can carry a production check that counts the symptom on the live board after the fix deploys.
- Worker images can build for arm64 as well as amd64.
- Boards can run on PostgreSQL (experimental) by setting a database URL.

## Bug fixes

- Cards no longer stay stuck as running when a check disappears; they move to a state where you can reply and resume them.
- Stale Git reference locks in guarded projects are cleared automatically, letting the next commit proceed.
- Cancelling a merge now prevents the push even if cancellation arrives while the merge is in progress.
- Merge holds accept only a clear approval reply, unchanged rebases approve automatically, and stale completed Git operations are cleaned up first.
- Long unbroken text in card drawers wraps instead of overflowing, and dropdown options are readable in both themes.
- Search finds matches across every completed card of the project, and cards named in notifications link straight to the card.
- Model pickers show when a model is unavailable on a worker or runner and prevent selecting or dispatching it.
- You can save model-role changes while a provision runs; the latest save applies when it finishes and Settings shows its status.
- Cancelling a card removes its worktree without asking when it contains only scratch files.
- Provider rate limits and capacity errors now trigger timed retries for work, merge, prompt-gate and work-check runs.
- If a provider revokes a token mid-turn, the board retries with its current sign-in, then asks for a new one.
- Merges reuse seeded Maven and Gradle dependencies, avoiding repeated downloads and rate-limit failures after server recreations.
- Review holds no longer block queued merges indefinitely, and fixes for findings on an open review are no longer held up by that review.
- Deployment questions stay open after a Not sure or free-text reply, so you can answer later; Does not apply cancels the lead.
- Merges, PR pushes and release pushes upload Git LFS objects first, so a push that adds LFS files no longer fails.
- Validation jobs can no longer leave a background process changing an artifact after it has been collected.
- Worker-provided files and logs are checked before the board serves or reads them, preventing unsafe links and oversized session data.
- Guest file copy-out enforces per-file and total size limits, so oversized files can no longer fill shared storage.
- Push subscriptions use the API key when it is the active credential, and are dropped when the session is revoked.
- Provider sign-in callbacks must match the pending sign-in's state before they can complete sign-in.
- Hosted Jira connections block additional IPv6 address formats that could route requests to private or local services.
- Hosted push notifications keep their destination pinned to the safety-checked address, and saving notification settings no longer overwrites a concurrent change.
- Sandbox validation jobs include installed dependencies, get more memory for browser checks, and apply their process limit only to the job itself.
- Read-only turn-token checks now recognize write-capable GitHub permissions even when private repositories return a 404.
- The board refuses project names that start with a dash, so none reach a command line.
- Worker and runner APIs reject requests with missing or incorrect tokens, and API-key answers are marked not to be stored.
- Many security fixes block planted symlinks, oversized reads, credential leaks and hidden-object pushes across worker-served files, board Git and release commands.

## Changes

- Work and merge turns run with the project's permissions and protected configuration while keeping credentials private.
- If a work turn moves the main checkout's branch, the board undoes the move or holds the project before anything merges.
- When the main guard holds the project on a tip you recognize, you can accept it with one action.
- The board automatically sends work back when checks find open blockers and includes them in later turns, with send-back, split, merge or cancel options when progress stalls.
- Worker runs now have CPU and process limits, and their processes are stopped when the run ends.
- The board runs read-only Alate and agent-data sync checks itself after merges, and tasks cannot check files outside their project.
- Release notes are composed once from the full release range, avoiding duplicate sections and excluding internal work.
- In PR mode, the pull request body comes from the merge turn's report.
- Worker and guest streams cap oversized output lines, dropping them with a run-log notice instead of growing without bound.
