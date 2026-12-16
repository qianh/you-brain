import { describe, expect, test } from "bun:test";

import { MacOsRemoteDesktopBridge } from "../../src/deck/remote-desktop/host-macos.js";

describe("macOS 远程桌面宿主", () => {
  test("助手未连接时不启动助手，不将防窥、锁屏、音频和窗口选择误报为成功", async () => {
    const bridge = new MacOsRemoteDesktopBridge();
    expect(await bridge.setPrivacy(true)).toBe(false);
    expect(await bridge.lockScreen()).toBe(false);
    expect(await bridge.setAudio(true)).toBe(false);
    expect(await bridge.listWindows()).toBeNull();
    expect(await bridge.selectWindow(-1)).toBe(false);
    expect(await bridge.selectWindow(0x100000000)).toBe(false);
    expect(await bridge.selectWindow(5)).toBe(false);
    await bridge.close();
  });
});
