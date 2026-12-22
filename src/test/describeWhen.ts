import { describe } from "bun:test";

/** Registers a suite only when `condition` holds; otherwise the call is a
 *  no-op and nothing registers.
 *
 *  bun counts a skipped suite (`describe.skipIf` / `describe.skip`) as one
 *  skipped test in its printed summary and junit output, but the inspector's
 *  TestReporter stream never reports a suite-level skip. Stryker's dry-run
 *  data-completeness check compares the summary against the inspector's
 *  events, so a suite-level skip whose condition is true fails every dry run
 *  with "bun's summary counts N skipped test(s), but the Bun inspector
 *  reported N-1" (OTTR-1511). Gate the registration itself instead: when the
 *  condition is false nothing registers, and both counts agree at zero.
 *
 *  Test-level skips (`test.skipIf`, `test.skip`) are fine: the inspector
 *  reports each of them. */
export type SuiteRegistrar = (name: string, fn: () => void) => void;

export function describeWhen(condition: boolean): SuiteRegistrar {
	return condition ? describe : () => {};
}
