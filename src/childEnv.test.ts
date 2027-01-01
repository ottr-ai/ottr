import { afterEach, describe, expect, test } from "bun:test";
import { installTimeoutMs } from "./childEnv.ts";

describe("installTimeoutMs", () => {
	const cap = process.env.OTTR_INSTALL_TIMEOUT_MS;

	afterEach(() => {
		if (cap === undefined) delete process.env.OTTR_INSTALL_TIMEOUT_MS;
		else process.env.OTTR_INSTALL_TIMEOUT_MS = cap;
	});

	test("an unset or unusable value falls back to the default", () => {
		delete process.env.OTTR_INSTALL_TIMEOUT_MS;
		expect(installTimeoutMs()).toBe(600_000);
		for (const bad of ["", "abc", "0", "-500", "1.5", "Infinity", "NaN"]) {
			process.env.OTTR_INSTALL_TIMEOUT_MS = bad;
			expect(installTimeoutMs()).toBe(600_000);
		}
	});

	test("a positive whole number overrides the default", () => {
		for (const good of ["500", "600000"]) {
			process.env.OTTR_INSTALL_TIMEOUT_MS = good;
			expect(installTimeoutMs()).toBe(Number(good));
		}
	});
});
