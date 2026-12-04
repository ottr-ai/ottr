import { afterAll, mock } from "bun:test";

/**
 * Registers bun module mocks that are undone at the calling file's end. bun's
 * mock.module replaces the module for later-loading files, and under the mutation
 * dry run's --config loader that replacement crosses file boundaries (OTTR-1399:
 * src/dev.test.ts's seedDemo stub reached src/server.sweepSeen.test.ts, whose raw
 * tracker.db open then failed with SQLITE_CANTOPEN). Pairing each registration with
 * the file's own afterAll makes every later-loading file see the real module however
 * this file's tests end — the fail-safe shape for the whole mock-leak class.
 *
 * `realExports` must be a plain-object snapshot of the real module taken before the
 * first mock.module call (a namespace spread); a live namespace's bindings would
 * follow the mock instead.
 */
export function mockModulesUndoneAtFileEnd(
	entries: Array<{
		specifier: string;
		mockFactory: () => Record<string, unknown>;
		realExports: Record<string, unknown>;
	}>,
): void {
	for (const { specifier, mockFactory } of entries)
		mock.module(specifier, mockFactory);
	afterAll(() => {
		for (const { specifier, realExports } of entries)
			mock.module(specifier, () => ({ ...realExports }));
	});
}
