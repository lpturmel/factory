// Network access guards for listening on 0.0.0.0 safely with Tailscale:
// - peerAllowed: accepts only loopback (127.0.0.0/8, ::1) and Tailscale peers
//   (100.64.0.0/10, fd7a:115c:a1e0::/48, including ::ffff: IPv4-mapped forms).
// - hostAllowed: DNS-rebinding guard accepting localhost, IP literals, *.ts.net
//   (Tailscale MagicDNS), and optional comma-separated FACTORY_ALLOWED_HOSTS.

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const TS_NET = /^([a-z0-9-]+\.)+ts\.net$/i;
const LOCAL_MDNS = /^[a-z0-9-]+\.local$/i;
const SINGLE_LABEL = /^[a-z0-9][a-z0-9-]{0,62}$/i;

function ipv4(s: string): number[] | null {
  const m = IPV4.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

export function peerAllowed(ip: string | null | undefined): boolean {
  if (!ip) return false;
  let a = ip.trim().toLowerCase();
  if (a.startsWith("::ffff:")) a = a.slice(7);
  const v4 = ipv4(a);
  if (v4) return v4[0] === 127 || (v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127);
  if (!/^[0-9a-f:]+$/.test(a)) return false;
  return a === "::1" || a === "0:0:0:0:0:0:0:1" || a.startsWith("fd7a:115c:a1e0:");
}

export function hostAllowed(host: string, extraHosts: string[] = []): boolean {
  const trimmed = host.trim();
  if (!trimmed) return false;
  if (LOCAL_HOST.test(trimmed)) return true;
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(:\d+)?$/i.exec(trimmed);
  if (!m) return false;
  const name = m[1].toLowerCase().replace(/\.$/, "");
  if (name.startsWith("[")) return true;
  if (ipv4(name)) return true;
  if (TS_NET.test(name)) return true;
  if (LOCAL_MDNS.test(name)) return true;
  if (SINGLE_LABEL.test(name)) return true;
  return extraHosts.some((h) => h.trim().toLowerCase() === name);
}

export function parseAllowedHosts(raw = process.env.FACTORY_ALLOWED_HOSTS): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
