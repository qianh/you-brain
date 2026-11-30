import { afterEach, describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";

import { deriveTunnelCipher, newTunnelEphemeral } from "@you-brain/protocol";

import { connectLan, isPrivateIpv4, LanLink, LanListener, lanHello, parseLanOffer, type LanAccept } from "../../src/dispatch/lan.js";
import { TunnelChannel } from "../../src/dispatch/tunnel.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

async function until(check: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`);
    await Bun.sleep(10);
  }
}

function channelPair() {
  const a = newTunnelEphemeral();
  const b = newTunnelEphemeral();
  const sid = "sid-0123456789";
  const initiator = new TunnelChannel(
    deriveTunnelCipher({ privateKey: a.privateKey, peerPublicKey: b.publicKey, sid, role: "initiator" }),
    async () => undefined,
    () => undefined,
    () => undefined,
  );
  let broken = 0;
  const responder = new TunnelChannel(
    deriveTunnelCipher({ privateKey: b.privateKey, peerPublicKey: a.publicKey, sid, role: "responder" }),
    async () => undefined,
    () => undefined,
    () => {
      broken += 1;
    },
  );
  cleanups.push(() => {
    initiator.close();
    responder.close();
  });
  return { sid, initiator, responder, broken: () => broken };
}

async function listen(accept: LanAccept, timing = {}) {
  const listener = new LanListener({ accept, loopback: true, timing });
  await listener.start();
  cleanups.push(() => listener.stop());
  const offer = listener.offer();
  if (!offer) throw new Error("没有地址");
  return offer;
}

function dial(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => resolve(socket));
    socket.once("error", reject);
    cleanups.push(() => socket.destroy());
  });
}

describe("局域网直连", () => {
  test("只认私有网段地址", () => {
    expect(isPrivateIpv4("192.168.1.5")).toBe(true);
    expect(isPrivateIpv4("10.0.0.8")).toBe(true);
    expect(isPrivateIpv4("172.20.1.1")).toBe(true);
    expect(isPrivateIpv4("::ffff:192.168.0.2")).toBe(true);
    expect(isPrivateIpv4("172.32.0.1")).toBe(false);
    expect(isPrivateIpv4("8.133.233.209")).toBe(false);
    expect(isPrivateIpv4("127.0.0.1")).toBe(false);
    expect(parseLanOffer({ port: 4000, addrs: ["8.8.8.8", "127.0.0.1"] })).toBeNull();
    expect(parseLanOffer({ port: 4000, addrs: ["8.8.8.8", "192.168.1.9"] })).toEqual({ port: 4000, addrs: ["192.168.1.9"] });
    expect(parseLanOffer({ port: 0, addrs: ["192.168.1.9"] })).toBeNull();
  });

  test("TCP 已连上但源地址不符合直连要求时，返回空以保留中转", async () => {
    const offer = await listen(() => false);
    const rejected = await connectLan(offer);
    if (rejected) cleanups.push(() => rejected.destroy());
    expect(rejected).toBeNull();
  });

  test("握手帧解不开或是重放的：拒绝连接，会话不受影响；新帧才认", async () => {
    const { sid, initiator, responder, broken } = channelPair();
    const accepted: LanLink[] = [];
    const offer = await listen((hello, link) => {
      if (hello.sid !== sid || !responder.receiveFresh(hello.sealed)) return false;
      accepted.push(link);
      return true;
    });

    // 伪造：随便一串
    const forged = await dial(offer.port);
    const forgedLink = new LanLink(forged);
    cleanups.push(() => forgedLink.close());
    await forgedLink.send(lanHello("dev-a", sid, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
    await until(() => forgedLink.closed, "伪造握手被断开");

    // 正常握手
    const sealed = initiator.sealNow({ k: "ping" });
    const good = new LanLink(await dial(offer.port));
    cleanups.push(() => good.close());
    await good.send(lanHello("dev-a", sid, sealed));
    await until(() => accepted.length === 1, "正常握手被认下");

    // 重放同一帧
    const replay = new LanLink(await dial(offer.port));
    cleanups.push(() => replay.close());
    await replay.send(lanHello("dev-a", sid, sealed));
    await until(() => replay.closed, "重放握手被断开");

    expect(accepted).toHaveLength(1);
    expect(responder.closed).toBe(false);
    expect(broken()).toBe(0);
  });

  test("对端不发任何帧（保活停了）：到时断开", async () => {
    let link: LanLink | null = null;
    let closed = false;
    const offer = await listen(
      (_hello, accepted) => {
        link = accepted;
        accepted.onClose = () => {
          closed = true;
        };
        return true;
      },
      { keepaliveMs: 50, deadMs: 200 },
    );
    const socket = await dial(offer.port);
    const body = Buffer.from(lanHello("dev-a", "sid-0123456789", "x"), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length);
    socket.write(Buffer.concat([header, body]));
    await until(() => link !== null, "握手到达");
    await until(() => closed, "保活超时后断开");
  });
});
