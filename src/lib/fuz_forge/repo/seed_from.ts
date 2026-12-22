/**
 * The checks a `seed_from` URL passes before `fuz_forge_repo_create` clones it: the
 * grammar, which also gives the canonical form (`seed_from_url_canonical`), then the
 * host policy (`seed_from_host_is_private`).
 *
 * These are a security boundary, since the value becomes the remote of a
 * `git clone --bare` that the server runs. Git takes far more than a web URL: a
 * `file://` seed would import any bare repo on the host's disk into a served one.
 * Credentials are refused because the URL is stored on the repo's cell, where they
 * could be read back.
 *
 * Both backends parse with a WHATWG URL parser and run the checks in this order, so a
 * URL off the grammar is refused as one whatever its host. The Rust twin is
 * `require_seed_from_url` in `crates/fuz_forge_server/src/handlers/seed_from.rs`, which
 * does both in one call.
 *
 * @module
 */

/**
 * The message for a `seed_from` off the grammar, whichever rule it broke. The two
 * backends agree on the `-32602` code and not on the text: here the dispatcher answers
 * a plain `invalid params`, and this shows only in the issues it adds in development.
 */
export const SEED_FROM_URL_MESSAGE =
	'seed_from must be an absolute http(s) URL with a host and no embedded credentials';

/**
 * The canonical form of a `seed_from` URL, or `null` unless it is an `http` or `https`
 * URL with a host and no credentials.
 *
 * Store and clone the result, never the input, because git reads some URLs differently.
 * `https://example.invalid\user:pw@evil.invalid/x.git` has the host `example.invalid`
 * here, while git given the same string dials `evil.invalid`.
 *
 * A private host passes: that is `seed_from_host_is_private`, run on the result's
 * `hostname`.
 */
export const seed_from_url_canonical = (value: string): string | null => {
	let url;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
	if (!url.hostname) return null;
	if (url.username || url.password) return null;
	return url.href;
};

/**
 * The message for a `seed_from` whose host `seed_from_host_is_private` refuses. Unlike
 * `SEED_FROM_URL_MESSAGE`, both backends send it to the client, so the two copies stay
 * the same.
 */
export const SEED_FROM_HOST_MESSAGE =
	'seed_from must not name a loopback, link-local, unspecified, or private-range host';

/** The eight 16-bit groups of an IPv6 address, once expanded. */
type Ipv6Groups = [number, number, number, number, number, number, number, number];

/** The four octets of an IPv4 address. */
type Ipv4Octets = [number, number, number, number];

const is_ipv6_groups = (groups: Array<number>): groups is Ipv6Groups => groups.length === 8;

const is_ipv4_octets = (octets: Array<number>): octets is Ipv4Octets => octets.length === 4;

/**
 * The eight groups of an IPv6 address, or `null` when `text` isn't one. It reads only
 * the form a WHATWG URL parser gives a `hostname`, without the brackets: lowercase hex,
 * at most one `::`, and no dotted-quad tail (`::ffff:127.0.0.1` arrives as
 * `::ffff:7f00:1`). The Rust twin parses with `std::net`.
 */
const ipv6_groups = (text: string): Ipv6Groups | null => {
	const halves = text.split('::');
	if (halves.length > 2) return null;
	const to_groups = (part: string): Array<number> | null => {
		if (!part) return [];
		const groups: Array<number> = [];
		for (const token of part.split(':')) {
			if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
			groups.push(parseInt(token, 16));
		}
		return groups;
	};
	const head = to_groups(halves[0] ?? '');
	const tail = halves.length === 2 ? to_groups(halves[1] ?? '') : [];
	if (head === null || tail === null) return null;
	if (halves.length === 1) return is_ipv6_groups(head) ? head : null;
	const gap = 8 - head.length - tail.length;
	if (gap < 1) return null;
	const expanded = [...head, ...Array.from({ length: gap }, () => 0), ...tail];
	return is_ipv6_groups(expanded) ? expanded : null;
};

/**
 * The four octets of a dotted-quad IPv4 address, or `null` when `text` isn't one. The
 * WHATWG URL parser has already turned the other spellings, such as `0177.0.0.1` and
 * `2130706433`, into this one. The Rust twin parses with `std::net`.
 */
const ipv4_octets = (text: string): Ipv4Octets | null => {
	const parts = text.split('.');
	if (parts.length !== 4) return null;
	const octets: Array<number> = [];
	for (const part of parts) {
		if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
		const octet = Number(part);
		if (octet > 255) return null;
		octets.push(octet);
	}
	return is_ipv4_octets(octets) ? octets : null;
};

/** Whether an IPv4 address falls in a range the seed policy refuses. */
const ipv4_is_private = ([a, b, c, d]: Ipv4Octets): boolean =>
	a === 127 || // loopback 127/8
	(a === 169 && b === 254) || // link-local 169.254/16
	a === 10 || // RFC 1918 10/8
	(a === 172 && b >= 16 && b <= 31) || // RFC 1918 172.16/12
	(a === 192 && b === 168) || // RFC 1918 192.168/16
	(a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
	(a === 0 && b === 0 && c === 0 && d === 0); // unspecified 0.0.0.0

/** Whether an IPv6 address falls in a range the seed policy refuses. */
const ipv6_is_private = (groups: Ipv6Groups): boolean => {
	const head_zero = groups.slice(0, 5).every((g) => g === 0);
	// IPv4-mapped `::ffff:a.b.c.d` decides on the embedded IPv4, so a mapped
	// spelling of a refused v4 literal is refused too.
	if (head_zero && groups[5] === 0xffff) {
		return ipv4_is_private([groups[6] >>> 8, groups[6] & 0xff, groups[7] >>> 8, groups[7] & 0xff]);
	}
	return (
		// unspecified `::` and loopback `::1` — the Rust twin's
		// `is_unspecified() || is_loopback()`, folded since they differ only in
		// the last group.
		(head_zero && groups[5] === 0 && groups[6] === 0 && groups[7] <= 1) ||
		(groups[0] & 0xffc0) === 0xfe80 || // link-local fe80::/10
		(groups[0] & 0xfe00) === 0xfc00 // ULA fc00::/7
	);
};

/**
 * Whether the host policy refuses the host of a `seed_from`, because it names the
 * server itself or a private network.
 *
 * A seed makes the server fetch a URL, so with any host allowed an admin could reach
 * whatever the server can, such as a cloud metadata endpoint at `169.254.169.254` or a
 * service on loopback. Setting `FUZ_FORGE_SEED_FROM_ALLOW_PRIVATE_HOSTS` turns the
 * policy off, to mirror from a LAN. The caller reads that variable, not this function.
 *
 * It refuses loopback (127/8, `::1`), link-local (169.254/16, fe80::/10), unspecified
 * (0.0.0.0, `::`), RFC 1918 (10/8, 172.16/12, 192.168/16), CGNAT (100.64/10), and ULA
 * (fc00::/7) addresses, and the IPv4-mapped IPv6 form of each IPv4 one. It also refuses
 * `localhost` and any name under `.localhost`, which a resolver may send to loopback,
 * with or without a trailing dot.
 *
 * Only the text is judged. A name that resolves into one of those ranges, such as
 * `127.0.0.1.nip.io`, passes, and git dials it.
 *
 * @param host - the `hostname` of a URL from `seed_from_url_canonical`, an IPv6 one
 * still in its brackets
 */
export const seed_from_host_is_private = (host: string): boolean => {
	if (host.startsWith('[') && host.endsWith(']')) {
		const groups = ipv6_groups(host.slice(1, -1));
		return groups !== null && ipv6_is_private(groups);
	}
	const octets = ipv4_octets(host);
	if (octets !== null) return ipv4_is_private(octets);
	// A trailing root dot names the same host.
	const name = host.endsWith('.') ? host.slice(0, -1) : host;
	return name === 'localhost' || name.endsWith('.localhost');
};
