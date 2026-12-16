# 0017. PostgreSQL 19.0 is the tested major

Date: 2026-12-16

## Status

accepted

## Context

ADR 0013 and the [PostgreSQL backend specification](../specs/postgres-backend.md) named PostgreSQL 18 as the minimum and tested major. Card C recorded the `library/postgres:18.6` image digest for the compose `postgres-test` service, the CI check job, and the future card F production profile. Dependabot filed PR #21 to move the pinned compose image to `library/postgres:19.0`, across the major boundary. A major bump changes the recorded tested-major statement, not only a digest, so the operator decided the question on OTTR-1426 (2026-12-16) and chose adoption.

Two facts make the adoption safe at the layout and code level. The official postgres 19 image keeps the data directory under `/var/lib/postgresql` (`PGDATA=/var/lib/postgresql/19/docker`), so the tmpfs-mounted disposable test service needs no layout change. The driver gate in `src/postgresDriver.ts` accepts `server_version_num` of 180000 or later, so the PostgreSQL 18 minimum stays in force.

One limit stays. The PostgreSQL-backed schema, migration, and parity tests run only in CI. This host has no docker, so the adoption ships before any local proof of the store code on 19.

## Decision

- PostgreSQL 19.0 is the tested major for compose, CI, and documentation. The minimum stays PostgreSQL 18.
- The tested image is `docker.io/library/postgres:19.0@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e`, recorded in docs/development.md from the official Docker Hub tag API.
- Card F reuses that exact digest for its optional production service.
- This ADR amends the tested-major clause of ADR 0013 and the specification's PostgreSQL test and compose contract. It changes nothing else in them.

## Consequences

- CI gives the first proof of the store code on PostgreSQL 19. A red CI check job there is the adoption's outstanding risk.
- A future tested-major move repeats this path: a new ADR, then the spec contract sentence, docs/development.md, and the compose, CI, and `compose.test.ts` pins in one change.
