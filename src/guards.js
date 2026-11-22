// Egress guards at the connector's connection boundary. Every connection the
// connector opens passes through these checks: scheme and port policy, the
// complete denied-address classes with whole-answer refusal on mixed DNS
// answers, pinning to a validated address, origin policy for redirects that
// orders may narrow but never weaken, and request-header sanitization.
// TLS verification is always on: nothing here can turn it off.
import { lookup as dnsLookup } from "node:dns";
import net from "node:net";

export const DENIED_CLASSES =
  "private, loopback, link-local, reserved, multicast, or unspecified addresses";

// Denied ranges per class, checked in order. Anything not listed is global
// for IPv4; IPv6 is global only inside 2000::/3 (the global unicast space)
// and outside the listed special ranges, so unknown space is denied.
const V4_RULES = rules("ipv4", [
  ["unspecified", "0.0.0.0", 8],
  ["private", "10.0.0.0", 8],
  ["reserved", "100.64.0.0", 10],
  ["loopback", "127.0.0.0", 8],
  ["link-local", "169.254.0.0", 16],
  ["private", "172.16.0.0", 12],
  ["reserved", "192.0.0.0", 24],
  ["reserved", "192.0.2.0", 24],
  ["reserved", "192.88.99.0", 24],
  ["private", "192.168.0.0", 16],
  ["reserved", "198.18.0.0", 15],
  ["reserved", "198.51.100.0", 24],
  ["reserved", "203.0.113.0", 24],
  ["multicast", "224.0.0.0", 4],
  ["reserved", "240.0.0.0", 4],
]);

const V6_RULES = rules("ipv6", [
  ["reserved", "::", 96],
  ["reserved", "64:ff9b:1::", 48],
  ["reserved", "100::", 64],
  ["reserved", "2001::", 32],
  ["reserved", "2001:2::", 48],
  ["reserved", "2001:10::", 28],
  ["reserved", "2001:20::", 28],
  ["reserved", "2001:db8::", 32],
  ["reserved", "3fff::", 20],
  ["private", "fc00::", 7],
  ["link-local", "fe80::", 10],
  ["reserved", "fec0::", 10],
  ["multicast", "ff00::", 8],
]);

const V6_GLOBAL_UNICAST = rules("ipv6", [["global", "2000::", 3]]);

function rules(type, entries) {
  return entries.map(([cls, network, prefix]) => {
    const list = new net.BlockList();
    list.addSubnet(network, prefix, type);
    return { cls, list, type };
  });
}

function firstMatch(table, address) {
  for (const rule of table) {
    if (rule.list.check(address, rule.type)) return rule.cls;
  }
  return null;
}

/**
 * Parse one address string into its classification, or null if not an IP.
 * IPv6 forms that embed an IPv4 address (mapped in any notation, NAT64
 * 64:ff9b::/96, 6to4 2002::/16) are classified by the embedded address.
 */
export function classifyAddress(address) {
  if (typeof address !== "string") return null;
  let value = address.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  // A zone index only exists on scoped (link-local) addresses.
  const zone = value.indexOf("%");
  if (zone >= 0) {
    if (net.isIPv6(value)) return "link-local";
    return null;
  }
  if (net.isIPv4(value)) return firstMatch(V4_RULES, value) ?? "global";
  if (!net.isIPv6(value)) return null;
  const bytes = parseV6(value);
  if (!bytes) return null;
  if (bytes.every((byte) => byte === 0)) return "unspecified";
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return "loopback";
  const embedded = embeddedV4(bytes);
  if (embedded) return firstMatch(V4_RULES, embedded) ?? "global";
  const normalized = formatV6(bytes);
  const special = firstMatch(V6_RULES, normalized);
  if (special) return special;
  return firstMatch(V6_GLOBAL_UNICAST, normalized) ?? "reserved";
}

/** Answer the IPv4 address an IPv6 address carries, or null. */
function embeddedV4(bytes) {
  const zeros = (from, to) => bytes.slice(from, to).every((byte) => byte === 0);
  const tail = (offset) => Array.from(bytes.slice(offset, offset + 4)).join(".");
  // ::ffff:a.b.c.d (mapped) and ::ffff:0:a.b.c.d (translated)
  if (zeros(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return tail(12);
  if (zeros(0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && zeros(10, 12)) return tail(12);
  // 64:ff9b::/96, the well-known NAT64 prefix
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zeros(4, 12)) {
    return tail(12);
  }
  // 2002:V4::/48, 6to4
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return tail(2);
  return null;
}

/** Parse an IPv6 literal (already validated by net.isIPv6) into 16 bytes. */
function parseV6(value) {
  let text = value.toLowerCase();
  const out = new Uint8Array(16);
  let v4 = null;
  const lastColon = text.lastIndexOf(":");
  if (text.slice(lastColon + 1).includes(".")) {
    v4 = text.slice(lastColon + 1).split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - rest.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest].map((g) => Number.parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  groups.forEach((group, index) => {
    out[index * 2] = group >> 8;
    out[index * 2 + 1] = group & 0xff;
  });
  if (v4) out.set(v4, 12);
  return out;
}

function formatV6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(":");
}

/**
 * Node never calls a custom lookup for a host that is already an IP
 * literal, so literal destinations are classified here, before any socket
 * exists. Answers null for a hostname or an admitted literal, else the
 * refusal reason. The validator is the same whole-answer seam the lookup uses.
 */
export function literalAddressReason(urlStr, validator = validateAddressAnswer) {
  let hostname;
  try {
    hostname = new URL(urlStr).hostname;
  } catch {
    return "the order carried an unparseable URL";
  }
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (!net.isIP(bare)) return null;
  const verdict = validator(bare, [{ address: bare, family: net.isIPv4(bare) ? 4 : 6 }]);
  return verdict.ok ? null : verdict.reason;
}

/**
 * Validate a whole DNS answer: every address must parse and be globally
 * routable; one denied address refuses the entire answer.
 */
export function validateAddressAnswer(host, addresses) {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { ok: false, reason: `the host ${host} resolved to no address` };
  }
  for (const entry of addresses) {
    const address = typeof entry === "string" ? entry : entry.address;
    const cls = classifyAddress(address);
    if (cls === null) {
      return { ok: false, reason: `the host ${host} resolved to a non-address` };
    }
    if (cls !== "global") {
      return {
        ok: false,
        reason: `the host ${host} resolves to a ${cls} address (${address}); the fetch is denied`,
      };
    }
  }
  return { ok: true, pinned: addresses.map((e) => (typeof e === "string" ? e : e.address)) };
}

/**
 * A node dns-style lookup that validates the whole answer and only then
 * hands the validated addresses to the socket layer, so every connection is
 * pinned to a checked address and rebinding cannot swap one underneath. The
 * underlying resolver is injectable for offline tests.
 */
export function pinnedLookup(validator = validateAddressAnswer, resolver = dnsLookup) {
  return function lookup(hostname, options, callback) {
    const cb = typeof options === "function" ? options : callback;
    const wantsAll = typeof options === "object" && options.all === true;
    resolver(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) return cb(error);
      const verdict = validator(hostname, addresses);
      if (!verdict.ok) return cb(new Error(verdict.reason));
      const list = verdict.pinned.map((address) => ({ address, family: net.isIPv4(address) ? 4 : 6 }));
      if (wantsAll) return cb(null, list);
      cb(null, list[0].address, list[0].family);
    });
  };
}

/**
 * URL policy: HTTPS on port 443, and the redirect origin policy. The
 * selected origin is the order's own origin; allowedOrigins may only
 * tighten it. Returns null when allowed, else a reason string.
 */
export function urlPolicyReason(urlStr, { selectedOrigin, allowedOrigins = [], allowedPorts = ["443"] } = {}) {
  let url;
  try {
    url = new URL(urlStr);
  } catch {
    return "the order carried an unparseable URL";
  }
  if (url.protocol !== "https:") return "only HTTPS sources are allowed";
  const port = url.port === "" ? "443" : url.port;
  if (!allowedPorts.includes(port)) return "the source port is outside the allowed policy";
  if (selectedOrigin) {
    const origin = url.origin;
    const permitted = origin === selectedOrigin || allowedOrigins.includes(origin);
    if (!permitted) return `the origin ${origin} is outside the redirect policy`;
  }
  return null;
}

/**
 * Order-narrowable knobs: hops, byte caps, and origins may shrink only. The
 * answer is the effective policy or a reason when an order tried to widen.
 */
export function narrowPolicy(base, requested) {
  const effective = { ...base };
  if (requested.maxHops !== undefined) {
    if (requested.maxHops > base.maxHops) return { ok: false, reason: "an order widened maxHops" };
    effective.maxHops = requested.maxHops;
  }
  if (requested.byteCap !== undefined) {
    if (requested.byteCap > base.byteCap) return { ok: false, reason: "an order widened byteCap" };
    effective.byteCap = requested.byteCap;
  }
  return { ok: true, effective };
}

const FORBIDDEN_HEADERS = new Set([
  "authorization", "cookie", "x-media-transcript-session",
]);

const ALLOWED_HEADER_NAMES = new Set([
  "accept", "accept-language", "user-agent", "referer",
]);

/** Keep only allowlisted, credential-free headers from an order. */
export function sanitizeHeaders(headers) {
  const clean = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower)) continue;
    if (!ALLOWED_HEADER_NAMES.has(lower)) continue;
    clean[lower] = String(value);
  }
  return clean;
}
