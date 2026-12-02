/**
 * Checks whether an address the syncer is about to connect to is on the public
 * internet. Same policy as isPublicAddress in src/lib/identity/resolve.ts; both
 * are tested against one fixture list in
 * src/lib/identity/public-address-parity.test.ts. Addresses are parsed rather
 * than matched as text, and anything outside the known public ranges is rejected.
 */

/** Non-public IPv4 blocks (RFC 6890, plus multicast and reserved space). */
const IPV4_NOT_PUBLIC = [
  ["0.0.0.0", 8], // this network, unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

/** Parses dotted-decimal IPv4 to a 32-bit number. Returns null if invalid. */
function ipv4Number(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

function isPublicIpv4(n) {
  return IPV4_NOT_PUBLIC.every(([base, bits]) => {
    const size = 2 ** (32 - bits);
    return Math.floor(n / size) !== Math.floor(ipv4Number(base) / size);
  });
}

/** Parses IPv6 to eight 16-bit groups. Returns null if invalid. */
function ipv6Groups(ip) {
  let text = ip.toLowerCase();
  const tail = [];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = ipv4Number(dotted[2]);
    if (n === null) return null;
    tail.push(Math.floor(n / 65536), n % 65536);
    text = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (s) => (s === "" ? [] : s.split(":"));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (![...head, ...rest].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const given = head.length + rest.length + tail.length;
  if (halves.length === 1 ? given !== 8 : given > 7) return null;
  return [
    ...head.map((g) => parseInt(g, 16)),
    ...Array(8 - given).fill(0),
    ...rest.map((g) => parseInt(g, 16)),
    ...tail,
  ];
}

/**
 * Whether an IPv4 or IPv6 address is on the public internet. IPv6 must be
 * global unicast (2000::/3). IPv4-mapped and NAT64 addresses are checked by
 * their embedded IPv4 address.
 */
export function isPublicAddress(ip) {
  if (typeof ip !== "string") return false;
  const v4 = ipv4Number(ip);
  if (v4 !== null) return isPublicIpv4(v4);
  const g = ipv6Groups(ip);
  if (!g) return false;
  const embedded = g[6] * 65536 + g[7];
  // ::ffff:a.b.c.d (mapped) and 64:ff9b::a.b.c.d (NAT64).
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicIpv4(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicIpv4(embedded);
  if ((g[0] & 0xe000) !== 0x2000) return false; // not global unicast: ::, ::1, fc00::/7, fe80::/10, ff00::/8 and the rest
  if (g[0] === 0x2001 && g[1] < 0x0200) return false; // 2001::/23 protocol assignments, Teredo among them
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x2002) return false; // 6to4, which can carry any IPv4 address
  if (g[0] === 0x3fff && g[1] < 0x1000) return false; // documentation (RFC 9637)
  return true;
}

/** Test fixtures for both policies: [address, isPublic]. */
export const ADDRESS_FIXTURES = [
  ["1.1.1.1", true],
  ["8.8.8.8", true],
  ["0.0.0.0", false],
  ["10.1.2.3", false],
  ["100.64.0.1", false],
  ["127.0.0.1", false],
  ["169.254.169.254", false],
  ["172.16.0.1", false],
  ["172.32.0.1", true],
  ["192.0.0.8", false],
  ["192.0.2.1", false],
  ["192.88.99.1", false],
  ["192.168.1.1", false],
  ["198.18.0.1", false],
  ["198.51.100.1", false],
  ["203.0.113.1", false],
  ["224.0.0.1", false],
  ["255.255.255.255", false],
  ["01.2.3.4", false],
  ["2606:4700:4700::1111", true],
  ["2a00:1450:4001:80b::200e", true],
  ["::", false],
  ["::1", false],
  ["fc00::1", false],
  ["fd12:3456::1", false],
  ["fe80::1", false],
  ["fe80::1%eth0", false],
  ["ff02::1", false],
  ["::ffff:8.8.8.8", true],
  ["::ffff:127.0.0.1", false],
  ["::ffff:7f00:1", false],
  ["::127.0.0.1", false],
  ["64:ff9b::8.8.8.8", true],
  ["64:ff9b::10.0.0.1", false],
  ["64:ff9b::a00:1", false],
  ["64:ff9b:1::a00:1", false],
  ["2001::1", false],
  ["2001:0:4136:e378:8000:63bf:3fff:fdd2", false],
  ["2001:db8::1", false],
  ["2002:a00:1::1", false],
  ["3fff::1", false],
  ["3fff:1000::1", true],
  ["4000::1", false],
  ["100::1", false],
  ["::ffff:0:0", false],
  ["1:2:3:4:5:6:7:8:9", false],
  ["2001:db8:::1", false],
  ["not an address", false],
];
