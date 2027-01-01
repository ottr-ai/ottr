# Spec: a release never loses a high or critical security finding

OTTR-1674 (operator decision, 2027-01-01, replacing the free-text duplicate
proof). Where the findings check's verdicts are applied
(`reviewCheckLoop`/`reviewAttemptOutcome` in src/turn.ts, `applyCheckVerdicts`
in src/scheduler.ts), a release review — the card has a `releaseVersion` — keeps
every finding whose security is `high` or `critical`, whatever the check
answers. Each overridden drop logs one line:
`- kept finding <id> (<security>): a release files it although the check said: <reason>`.
The finding files its card, and the card holds the release through the existing
findings hold, so nothing publishes over it. Every other finding, each ordinary
review, and the dedupe of leads work as before: a duplicate card costs one short
turn, and a lost blocker costs a release.
