# The board reacts to low disk space (OTTR-1676)

The start gate reads the board data volume's free space live at every claim
(one `statfsSync` with `bavail`, no cache, no state). The volume is
`OTTR_DATA_DIR` (default `/data`): the folder that holds the cards and the
sessions — the `ottr-data` compose volume the workers mount read-write.
`OTTR_SERVER_DATA_DIR` (`ottr-state`) is a different volume and never the
check's subject.

- Warn below the smaller of 10 % and 25 GiB free: one
  `The data disk (<dir>) is low (<free> free)` line beside the /tmp notices.
- Hold below the smaller of 4 % and 10 GiB free: no new work turn starts on
  any runner (a vm turn included). Merges, board checks and requeued
  work-check retries (`checkRetries`, the OTTR-1463 check-only path) go on.
  The hold lifts by itself when the space is back; the card's stored reason
  is rewritten by the next held claim and cleared by the claim that starts
  the turn.
- `TurnOps.tmpFullLine` and `TurnOps.dataFullLine` are required: the compiler
  proves every server wired them. A full local /tmp holds merges too.

docs/WORKERS.md carries the operator-facing text, including the caveat that
an installation without a size limit for Docker's disk cannot see the free
space of its host.

## Accepted limits

- Finding 5: a card that already prepares still starts — the hold reads at
  the claim, not at the spawn.
- Finding 10: an open page shows the warning's change with the next board
  event, not on a dedicated publish.
- Finding 11: the card drawer can show the old reason until the card starts.
- Finding 18: the merge-start test pins `state !== "queued"`, not the run's
  launch.
- Findings 20 and 22: the board reads the free space when it builds its state,
  not in the supervisor's host checks, and the warning names no large folders.
