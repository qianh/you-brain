import { describe, expect, test } from "bun:test";

import {
  deduplicateNodes,
  maskServerAddress,
  maskSubscriptionUrl,
  parseProxyLinks,
} from "../../src/proxy/parser.js";

describe("proxy link parser", () => {
  test("parses vless reality, hy2, trojan, ss, vmess, tuic and skips xhttp", () => {
    const vmessPayload = Buffer.from(
      JSON.stringify({
        v: "2",
        ps: "VMess-HK",
        add: "198.51.100.10",
        port: "443",
        id: "11111111-1111-1111-1111-111111111111",
        aid: "0",
        scy: "auto",
        net: "ws",
        host: "cdn.example.com",
        path: "/ws",
        tls: "tls",
      }),
    ).toString("base64");

    const ssUserinfo = Buffer.from("aes-256-gcm:testpass").toString("base64");
    const links = [
      "vless://22222222-2222-2222-2222-222222222222@198.51.100.11:443?security=reality&sni=example.com&pbk=pub123&sid=abcd&flow=xtls-rprx-vision#VLESS-JP",
      "vless://22222222-2222-2222-2222-222222222222@198.51.100.12:443?type=xhttp&security=tls#Skip-XHTTP",
      "hy2://secret-pass@198.51.100.13:8443?sni=hy2.example.com&insecure=1&obfs=salamander&obfs-password=obfspw#HY2-SG",
      "trojan://trojan-pw@198.51.100.14:443?sni=tr.example.com&type=grpc&serviceName=svc#Trojan-US",
      `ss://${ssUserinfo}@198.51.100.15:8388#SS-TW`,
      `vmess://${vmessPayload}`,
      "tuic://33333333-3333-3333-3333-333333333333:tuicpw@198.51.100.16:443?sni=tuic.example.com&alpn=h3#TUIC-UK",
    ].join("\n");

    const res = parseProxyLinks(links);
    expect(res.skippedUnsupported).toBe(1);
    expect(res.failedLines).toBe(0);
    expect(res.nodes.map((n) => n.type)).toEqual([
      "vless",
      "hysteria2",
      "trojan",
      "shadowsocks",
      "vmess",
      "tuic",
    ]);

    const vless = res.nodes[0]!;
    expect(vless.tag).toBe("VLESS-JP");
    expect((vless.tls as Record<string, unknown>).reality).toEqual({
      enabled: true,
      public_key: "pub123",
      short_id: "abcd",
    });
    expect((vless.tls as Record<string, unknown>).utls).toEqual({
      enabled: true,
      fingerprint: "chrome",
    });

    const hy2 = res.nodes[1]!;
    expect(hy2.obfs).toEqual({ type: "salamander", password: "obfspw" });
  });

  test("decodes base64 subscription payload and avoids reserved tags", () => {
    const raw = [
      "trojan://pw1@198.51.100.20:443#proxy",
      "trojan://pw2@198.51.100.21:443#direct",
      "trojan://pw3@198.51.100.22:443#dup",
      "trojan://pw4@198.51.100.23:443#dup",
    ].join("\n");
    const encoded = Buffer.from(raw, "utf8").toString("base64");
    const res = parseProxyLinks(encoded);
    expect(res.nodes.map((n) => n.tag)).toEqual(["proxy-2", "direct-2", "dup", "dup-2"]);
  });

  test("deduplicates identical nodes and masks IP/URLs", () => {
    const a = { type: "trojan", tag: "NodeA", server: "198.51.100.30", server_port: 443, password: "p1" };
    const b = { type: "trojan", tag: "NodeA-copy", server: "198.51.100.30", server_port: 443, password: "p1" };
    const c = { type: "trojan", tag: "NodeA", server: "198.51.100.31", server_port: 443, password: "p2" };
    const merged = deduplicateNodes([[a], [b, c]]);
    expect(merged.length).toBe(2);
    expect(merged.map((n) => n.tag)).toEqual(["NodeA", "NodeA-2"]);

    expect(maskServerAddress("203.0.113.42")).toBe("203.0.x.42");
    expect(maskSubscriptionUrl("https://sub.example.com/api/v1/client/subscribe?token=secret").urlMasked).not.toContain("secret");
  });
});
