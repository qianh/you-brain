import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DaemonProvider } from "../../src/daemon-context.js";
import { MarkdownView } from "../../src/components/ui.js";
import Missions from "../../src/pages/missions.js";

const original = Object.getOwnPropertyDescriptor(globalThis, "window");
beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { origin: "http://127.0.0.1:4802" } },
  });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "window", original);
  else Reflect.deleteProperty(globalThis, "window");
});

test("交付表格逐台显示，窄屏保留列名，设备返回的内容仍按文本处理", () => {
  const source = "| 设备 | 版本 |\n|---|---:|\n| 甲机 | `2.0` |\n| <img> | 未返回 |";
  const html = renderToStaticMarkup(<MarkdownView tables source={source} />);
  expect(html.match(/<tr>/g)).toHaveLength(3);
  expect(html.match(/scope="col"/g)).toHaveLength(2);
  expect(html.match(/data-label="版本"/g)).toHaveLength(2);
  expect(html).toContain("<code>2.0</code>");
  expect(html).toContain("&lt;img&gt;");
  expect(renderToStaticMarkup(<MarkdownView source={source} />)).not.toContain("<table");
});

test("自主任务直接进入原版 Alma，仅保留独立手机授权入口", () => {
  const html = renderToStaticMarkup(
    <DaemonProvider>
      <Missions target={null} />
    </DaemonProvider>,
  );
  expect(html).toContain("正在启动 Alma");
  expect(html).toContain("手机授权");
  expect(html).not.toContain("U-Brain 历史任务");
});
