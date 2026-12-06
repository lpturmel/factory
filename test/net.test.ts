import { describe, expect, test } from "bun:test";
import { hostAllowed, peerAllowed } from "../server/core/net.ts";

describe("Tailscale & loopback network guards", () => {
  test("peerAllowed accepts loopback and Tailscale IPv4/IPv6 peers and rejects LAN/public IPs", () => {
    expect(peerAllowed("127.0.0.1")).toBe(true);
    expect(peerAllowed("::1")).toBe(true);
    expect(peerAllowed("::ffff:127.0.0.1")).toBe(true);
    expect(peerAllowed("100.64.0.1")).toBe(true);
    expect(peerAllowed("100.101.202.5")).toBe(true);
    expect(peerAllowed("::ffff:100.127.255.254")).toBe(true);
    expect(peerAllowed("fd7a:115c:a1e0::1234")).toBe(true);

    expect(peerAllowed("192.168.1.42")).toBe(false);
    expect(peerAllowed("10.0.0.5")).toBe(false);
    expect(peerAllowed("100.63.255.255")).toBe(false);
    expect(peerAllowed("100.128.0.1")).toBe(false);
    expect(peerAllowed("8.8.8.8")).toBe(false);
    expect(peerAllowed(null)).toBe(false);
  });

  test("hostAllowed accepts localhost, IPs, *.ts.net, short MagicDNS names, *.local, and configured hosts", () => {
    expect(hostAllowed("127.0.0.1:4317")).toBe(true);
    expect(hostAllowed("localhost:4317")).toBe(true);
    expect(hostAllowed("100.88.12.34:4317")).toBe(true);
    expect(hostAllowed("macbook.tail1234.ts.net:4317")).toBe(true);
    expect(hostAllowed("macbook.tail1234.ts.net.:4317")).toBe(true);
    expect(hostAllowed("macbook:4317")).toBe(true);
    expect(hostAllowed("macbook.local:4317")).toBe(true);
    expect(hostAllowed("factory.internal.lan:4317", ["factory.internal.lan"])).toBe(true);

    expect(hostAllowed("evil.com:4317")).toBe(false);
    expect(hostAllowed("attacker.example.org:4317")).toBe(false);
  });
});
