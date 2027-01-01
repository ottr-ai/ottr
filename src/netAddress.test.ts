import { describe, expect, test } from "bun:test";
import { hrefRefusal } from "./gitHttp.ts";
import { assertAllowedHost, JiraError, type JiraNet } from "./jira.ts";
import { blockedAddress } from "./netAddress.ts";
import fc from "./test/properties.ts";

/**
 * The shared reserved-address table must give the same verdict from both of its callers:
 * the LFS href belt (hrefRefusal in src/gitHttp.ts) and the Jira hosted-mode guard
 * (assertAllowedHost in src/jira.ts). The table rows are the forms a hostile LFS href
 * used to get through — the IPv6 spellings that carry a private IPv4 (6to4, NAT64
 * local-use, IPv4-translated) and the reserved IPv4 ranges — plus the public counterpart
 * of each form, which both callers must keep allowing.
 */

/** The pinned origin's host: never a table row, so no origin exemption applies. */
const ORIGIN_HOST = "upstream.example";
const href = (host: string) => `https://${host}/storage/x`;

/** Jira's caller: hosted mode, and a lookup that must never run (each row is a literal). */
const hosted: JiraNet = {
	hosted: true,
	lookup: () => Promise.reject(new Error("lookup must not run")),
};

/** null when Jira allows the host, its "blocked" message when the guard refuses it. */
async function jiraVerdict(site: string): Promise<string | null> {
	try {
		await assertAllowedHost(site, hosted);
		return null;
	} catch (err) {
		if (err instanceof JiraError && err.kind === "blocked") return err.message;
		throw err;
	}
}

/** The review's repro rows, and the public counterpart of each blocked form. */
const rows: { host: string; blocked: boolean }[] = [
	{ host: "[2002:a00:5::]", blocked: true },
	{ host: "[64:ff9b:1::a00:5]", blocked: true },
	{ host: "[::ffff:0:a00:5]", blocked: true },
	{ host: "192.0.0.8", blocked: true },
	{ host: "198.18.0.1", blocked: true },
	{ host: "224.0.0.1", blocked: true },
	{ host: "93.184.216.34", blocked: false },
	{ host: "[2606:2800:220:1:248:1893:25c8:1946]", blocked: false },
	{ host: "[64:ff9b::5db8:d822]", blocked: false },
	{ host: "[2002:5db8:d822::1]", blocked: false },
	{ host: "[::ffff:0:5db8:d822]", blocked: false },
];

describe("one address table, both callers", () => {
	for (const { host, blocked } of rows) {
		test(`${host}: both callers ${blocked ? "refuse" : "allow"}`, async () => {
			const lfs = hrefRefusal(href(host), ORIGIN_HOST);
			const jira = await jiraVerdict(href(host));
			const table = blockedAddress(host.replace(/^\[(.*)\]$/, "$1"));
			expect(lfs !== null).toBe(table);
			expect(jira !== null).toBe(table);
			expect(table).toBe(blocked);
		});
	}

	test("every generated IPv4 address: both callers match the table", async () => {
		const addresses = fc
			.array(fc.nat({ max: 255 }), { minLength: 4, maxLength: 4 })
			.map((o) => o.join("."));
		await fc.assert(
			fc.asyncProperty(addresses, async (host) => {
				const table = blockedAddress(host);
				expect(hrefRefusal(href(host), ORIGIN_HOST) !== null).toBe(table);
				expect((await jiraVerdict(href(host))) !== null).toBe(table);
			}),
		);
	});

	test("every generated IPv6 literal: both callers match the table", async () => {
		const addresses = fc
			.array(fc.nat({ max: 0xffff }), { minLength: 8, maxLength: 8 })
			.map((g) => `[${g.map((n) => n.toString(16)).join(":")}]`);
		await fc.assert(
			fc.asyncProperty(addresses, async (host) => {
				const table = blockedAddress(host.replace(/^\[(.*)\]$/, "$1"));
				expect(hrefRefusal(href(host), ORIGIN_HOST) !== null).toBe(table);
				expect((await jiraVerdict(href(host))) !== null).toBe(table);
			}),
		);
	});
});
