/**
 * The one reserved-address table behind the board's two outbound address belts: the Jira
 * hosted-mode guard (src/jira.ts `assertAllowedHost`, on the site's literal host and every
 * DNS answer) and the LFS href belt (src/gitHttp.ts `hrefRefusal`, on every
 * upstream-signed download href and redirect hop). One table, so the two belts cannot
 * drift apart again: the former LFS copy let through the IPv6 forms that carry an
 * embedded private IPv4 — 6to4 2002::/16, NAT64 local-use 64:ff9b:1::/48 and the
 * IPv4-translated ::ffff:0:a.b.c.d — plus 192.0.0.0/24 and 198.18.0.0/15, and it passed
 * everything at or above 224.0.0.0. Deny-list only: a name is not an address here
 * (`blockedAddress` refuses it), and each caller handles names on its own — Jira resolves
 * before the check, the LFS belt exempts the pinned origin's host and skips other names.
 * The table test in src/netAddress.test.ts runs every row through both callers and
 * requires one verdict.
 */

/** Expands a dotted-quad IPv4 address into its four octets, or null when `ip` is not one. */
export function ipv4Octets(ip: string): number[] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const out: number[] = [];
	for (const p of parts) {
		if (!/^\d{1,3}$/.test(p)) return null;
		const n = Number(p);
		if (n > 255) return null;
		out.push(n);
	}
	return out;
}

/** The reserved IPv4 ranges the belts refuse: 0/8, loopback, RFC1918, link-local, CGNAT,
 * 192.0.0.0/24, benchmarking 198.18.0.0/15, and multicast or worse from 224.0.0.0 up. */
export function blockedV4(o: number[]): boolean {
	const [a = 0, b = 0, c = 0] = o;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 192 && b === 0 && c === 0) ||
		(a === 198 && (b === 18 || b === 19)) ||
		a >= 224
	);
}

/** Eight 16-bit groups, or null when `ip` is not an IPv6 address. */
export function ipv6Groups(ip: string): number[] | null {
	let s = ip.replace(/%.*$/, "");
	let tail: number[] = [];
	const lastColon = s.lastIndexOf(":");
	if (s.slice(lastColon + 1).includes(".")) {
		const o = ipv4Octets(s.slice(lastColon + 1));
		if (!o) return null;
		const [a = 0, b = 0, c = 0, d = 0] = o;
		tail = [(a << 8) | b, (c << 8) | d];
		s = s.slice(0, lastColon + 1);
		if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const parse = (h: string): number[] | null => {
		if (h === "") return [];
		const out: number[] = [];
		for (const g of h.split(":")) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
			out.push(Number.parseInt(g, 16));
		}
		return out;
	};
	const head = parse(halves[0] ?? "");
	const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
	if (!head || !rest) return null;
	const given = head.length + rest.length + tail.length;
	if (halves.length === 1) return given === 8 ? [...head, ...tail] : null;
	if (given > 7) return null;
	return [...head, ...new Array<number>(8 - given).fill(0), ...rest, ...tail];
}

/** True when the 8-group address is reserved or carries an embedded private IPv4: the
 * mapped, compatible, translated, NAT64 and 6to4 forms are judged by that IPv4. */
export function blockedV6(g: number[]): boolean {
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
	const v4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
	const zeroPrefix = g.slice(0, 5).every((x) => x === 0);
	// ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible; covers :: and ::1).
	if (zeroPrefix && (g5 === 0xffff || g5 === 0)) return blockedV4(v4);
	// ::ffff:0:a.b.c.d (IPv4-translated, RFC 2765): IPv4 in the last 32 bits.
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0)
		return blockedV4(v4);
	// 64:ff9b::/96 (NAT64 well-known prefix, RFC 6052): IPv4 in the last 32 bits.
	if (g0 === 0x64 && g1 === 0xff9b && g.slice(2, 6).every((x) => x === 0))
		return blockedV4(v4);
	// 64:ff9b:1::/48 (NAT64 local-use prefix, RFC 8215): block the whole prefix.
	// Which 32 bits hold the embedded IPv4 depends on the configured RFC 6052
	// prefix length (the /48, /56 and /64 rows order the bytes differently),
	// so the guard does not decode it. RFC 8215 reserves the /48 for local-use
	// translation into the operator's own IPv4 network; no public site lives there.
	if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
	// 2002::/16 (6to4): IPv4 at bits 16-47.
	if (g0 === 0x2002) return blockedV4([g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff]);
	return (
		(g0 & 0xfe00) === 0xfc00 || // fc00::/7 unique local
		(g0 & 0xffc0) === 0xfe80 || // fe80::/10 link-local
		(g0 & 0xff00) === 0xff00 // ff00::/8 multicast
	);
}

/** True when the address is private, loopback, link-local, unspecified or not an IP at all. */
export function blockedAddress(ip: string): boolean {
	const v4 = ipv4Octets(ip);
	if (v4) return blockedV4(v4);
	const v6 = ipv6Groups(ip);
	return v6 ? blockedV6(v6) : true;
}
