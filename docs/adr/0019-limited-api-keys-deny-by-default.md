# 0019. Limited API keys have their own API

Date: 2027-01-01

## Status

accepted

## Context

The board had one API key with full admin rights. Local agents used `docker exec` instead, which gives full access to the server. Agents and remote clients need keys with fewer rights.

The first design let a limited key use the routes and the state message of the browser. A filter then removed the data that the key must not see. A check found 36 problems in it. Most of them had one cause: a filter that forgets one field leaks that field. A reply was also a problem, because the browser's reply route can approve merges and start releases.

## Decision

- Limited keys get a separate small API below `/api/v1/`, in `src/apiV1.ts`. No other route reads the `Authorization` header.
- One table lists all routes with their levels. A request without a row does not exist.
- Each answer adds named fields. It never removes fields from a larger object.
- A key can answer only a question that the agent asked. The board records this when the turn ends. The board keeps its own decisions for the user.
- The name of the key is part of the card text, not of a separate column.
- The raw key has the prefix `ottr_`. The board stores only its hash.

The behavior is in [docs/specs/api-keys.md](../specs/api-keys.md).

## Consequences

- A new field or route of the board is not visible to a key until somebody adds it to `src/apiV1.ts`.
- A client polls, because the API has no streams.
- Hosted mode has no limited keys.
- A key does not stop a program on the host that can use Docker or read the data of the board.
