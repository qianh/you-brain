import { expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Mission, MissionOptions, MissionSummary } from "@you-brain/core/http/types.js";
import { createBrowserDaemon } from "../../src/api/client.js";
import { DaemonProvider } from "../../src/daemon-context.js";
import { matchCommands, MissionComposer } from "../../src/pages/mission-composer.js";
import { attachmentMeta, downloadAttachment, missionDraft, quotedMessage } from "../../src/pages/mission-drafts.js";
import { outMention, workspaceProject, workspaceEntries as workspacePaths, WorkspaceDock } from "../../src/pages/mission-workspace.js";
import { paneIds, readPanes, dropEdge, insertPane } from "../../src/pages/mission-split.js";
import { localClock, scheduledTime, SendDialog, ScheduledSend } from "../../src/pages/mission-schedule.js";
import { groupedAttachments, replyText } from "../../src/pages/missions.js";
import { localMatch, sections, workspaceEntries } from "../../src/pages/mission-sidebar.js";

async function settle(editor: ReturnType<typeof missionDraft>) {
  if (!editor.read().files.some(f => !f.error && f.offset < f.source.size)) return;
  await new Promise<void>(resolve => {
    const unsubscribe = editor.subscribe(() => {
      if (editor.read().files.some(f => !f.error && f.offset < f.source.size)) return;
      unsubscribe();
      resolve();
    });
  });
}
function withOrigin<T>(run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "http://localhost" } } });
    return run();
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("原版附件分片与已发送的内容一致，保留类型、名称和顺序", async () => {
  const blocks = new Map<string, Map<number, string>>();
  const uploads: string[] = [];
  const client = withOrigin(() => createBrowserDaemon({
    fetch: (async (path, init) => {
      if (init?.method === "POST") {
        expect(path).toBe("/api/missions/attachments");
        const body = JSON.parse(String(init.body));
        const bytes = atob(body.data);
        expect(bytes.length).toBeLessThanOrEqual(131072);
        if (!blocks.has(body.id)) blocks.set(body.id, new Map());
        blocks.get(body.id)!.set(body.offset, body.data);
        uploads.push(body.name);
        const offset = body.offset + bytes.length;
        return Response.json({ offset, complete: body.size === offset });
      }
      const pathInfo = String(path).split("/");
      expect(pathInfo.slice(0, 5)).toEqual(["", "api", "missions", "task", "attachment"]);
      const files = blocks.get(pathInfo[5]!)!;
      const data = files.get(Number(pathInfo[6]))!;
      const offset = Number(pathInfo[6]) + atob(data).length;
      return Response.json({ data, offset, complete: !files.has(offset) });
    }) as typeof fetch,
  }));
  const project = missionDraft(client, "composer-test:a");
  const bytes = new Uint8Array(262150).map((_, i) => i % 255);
  const original = new File([bytes], "测试文档.txt", { type: "text/plain" });
  project.add([original, new File(["a"], "图.png", { type: "image/png" })]);
  await settle(project);
  expect(uploads.sort()).toEqual(["图.png", "测试文档.txt", "测试文档.txt", "测试文档.txt"]);
  const { files } = project.read();
  expect(files.map(f => f.attachment.name)).toEqual(["测试文档.txt", "图.png"]);
  expect(files.map(f => f.error)).toEqual([undefined, undefined]);
  const saved = await downloadAttachment(client, "task", files[0]!.attachment, new AbortController().signal);
  expect(saved.name).toBe(original.name);
  expect(saved.type).toBe(original.type);
  expect(new Uint8Array(await saved.arrayBuffer())).toEqual(bytes);
});

test("上传失败只重试对应文件，删除后迟到回包不会把草稿写回来", async () => {
  let fail = true;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const draft = missionDraft({ missionUpload: async ({ name, size }) => {
    if (fail) throw Error("模拟掉线");
    if (name === "slow") await pending;
    return { offset: size, complete: true };
  } }, "composer-test:pending");
  const upload = new File(["hello"], "one.txt");
  draft.add([upload]);
  await settle(draft);
  const old = draft.read().files[0]!;
  expect(old.error).toContain("模拟掉线");
  fail = false;
  draft.add([old.source], old.attachment.id);
  await settle(draft);
  expect(draft.read().files).toHaveLength(1);
  expect(draft.read().files[0]!.offset).toBe(5);
  expect(draft.read().files[0]!.attachment.id).not.toBe(old.attachment.id);
  draft.add([new File(["slow"], "slow")]);
  await Promise.resolve();
  draft.remove(draft.read().files[1]!.attachment.id);
  finish();
  await pending;
  expect(draft.read().files.map(f => f.attachment.name)).toEqual(["one.txt"]);
});

test("仅有附件可以启动、追问和补充，旧主机和传输中不允许误发", () => {
  const render = (start: boolean, ready: boolean, supports: boolean) => withOrigin(() => {
    const store = missionDraft({ missionUpload: async () => ({ offset: 1, complete: true }) }, "composer-test:files");
    store.add([new File(["x"], "file.txt")]);
    const draft = store.read();
    const attachments = draft.files.map(f => f.attachment);
    return renderToStaticMarkup(<DaemonProvider>
      <MissionComposer editor={{ ...store, ...draft, ready, filled: true, attachments, message: "" }}
        reference={createRef()} supports={supports} busy={false} disabled={false} start={start}
        placeholder="消息" send="发送" onSend={() => {}} tools={null} actions={[]}/>
    </DaemonProvider>);
  });
  const send = (html: string) => html.match(/<button[^>]+class="ms-send"[^>]+>/)?.[0];
  for (const start of [true, false]) {
    const html = render(start, true, true);
    expect(html).toContain('type="file"');
    expect(html).toContain('aria-label="移除 file.txt"');
    expect(send(html)).toContain(start ? 'type="submit"' : 'type="button"');
    expect(send(html)).not.toContain("disabled");
    expect(send(render(start, true, false))).toContain("disabled");
    expect(send(render(start, false, true))).toContain("disabled");
  }
});

test("分片异常不会误报上传或下载成功，单条最多六个文件", async () => {
  const file = new File(["hello"], "note.txt");
  const draft = missionDraft({ missionUpload: async () => ({ offset: 0, complete: true }) }, "composer-test:limits");
  draft.add(Array(7).fill(file));
  await settle(draft);
  expect(draft.read().files).toHaveLength(6);
  expect(draft.read().warning).toContain("6");
  expect(draft.read().files.every(f => f.error)).toBe(true);
  await expect(downloadAttachment({ missionDownload: async () => ({ data: "", offset: 0, complete: false }) },
    "task", attachmentMeta(file), new AbortController().signal)).rejects.toThrow("不完整");
  expect(() => attachmentMeta(new File([], "empty.txt"))).toThrow("空文件");
});

test("多段引用保留换行、去重，命令和文件确认独立于正文", () => {
  const draft = missionDraft({ missionUpload: async () => ({ offset: 0, complete: false }) }, "composer-test:quote");
  draft.cite("段落\n二");
  draft.cite("段落\n二");
  draft.cite("文件");
  draft.write("请解释");
  expect(quotedMessage(draft.read())).toBe("> 段落\n> 二\n\n> 文件\n\n请解释");
  draft.dropQuote(1);
  expect(quotedMessage(draft.read())).toBe("> 段落\n> 二\n\n请解释");
  const actions = [{ name: "model", description: "选择模型", run: () => {} }];
  expect(matchCommands("/mo", actions, [])).toEqual(actions);
  expect(matchCommands("输入 /mo", actions, [])).toEqual([]);
  expect(matchCommands("请看 @FILE", [], ["file.txt", "other"])[0]?.name).toBe("file.txt");
  draft.clear();
  expect(quotedMessage(draft.read())).toBe("");
});

test("置顶且需审批会保留在待处理区域，稍后和归档移出活跃分组", () => {
  const row = (id: string, patch: Partial<MissionSummary>) => ({ id, status: "running", project: "Demo", ...patch }) as MissionSummary;
  const later = Date.now() + 300_000;
  const rows = [
    row("pending", { pinned: true, needsInput: true }), row("task", {}), row("done", { status: "passed" }),
    row("later", { laterUntil: later + 1, pinned: true }), row("soon", { laterUntil: later, needsInput: true }),
    row("archived", { archived: true, pinned: true }), row("expired", { laterUntil: 5 }),
  ];
  const lists = sections(rows, false);
  const ids = (items: MissionSummary[]) => items.map(item => item.id);
  expect(ids(lists.pinned)).toEqual(["pending"]);
  expect(ids(lists.attention)).toEqual(["pending"]);
  expect(ids(lists.jobs)).toEqual(["task", "expired"]);
  expect(ids(lists.later)).toEqual(["soon", "later"]);
  expect(ids(lists.archived)).toEqual(["archived"]);
  expect(ids(lists.projects.get("Demo")!)).toEqual(["done"]);
  expect(ids(sections(rows, true).projects.get("Demo")!)).toEqual(["task", "done", "expired"]);
});

test("追加的多个文件显示在各自指令下，旧记录和越界索引仍可读取", () => {
  const files = ["a", "b", "c", "d"].map(name => attachmentMeta(new File(["x"], name)));
  const groups = groupedAttachments(files, { "0": [files[1]!.id], "2": [files[2]!.id], "8": [files[3]!.id] }, 3);
  expect(groups.map(list => list.map(f => f.name))).toEqual([["a", "d"], ["b"], [], ["c"]]);
  expect(groupedAttachments(files, undefined, 0)).toEqual([files]);
});

test("按 Alma 的多词搜索匹配项目、对话和助手名，忽略重音", () => {
  const row = { title: "Café", project: "Demo", provider: "codex-cli" } as MissionSummary;
  expect(localMatch("DEMO  cafe codex", row)).toBe(true);
  expect(localMatch("other cafe", row)).toBe(false);
});

test("九个可见工作区保留当前选择，卡片最多六项，收起后不丢列表", () => {
  const names = Array.from({ length: 13 }, (_, i) => "demo-" + i);
  for (const cards of [true, false]) {
    const { all, shown, hidden } = workspaceEntries(names, "demo-10", cards);
    expect(shown).toHaveLength(cards ? 6 : 9);
    expect(shown[0]).toBe("");
    expect(shown.at(-1)).toBe("demo-10");
    expect(new Set([...shown, ...hidden])).toEqual(new Set(all));
  }
  expect(workspaceEntries(names.slice(0, 9), "demo-4", false).hidden).toEqual([]);
});

test("原版定时默认按本机日期，今天已过的时刻推至明天，不接受无效日期", () => {
  const now = new Date(2026, 11, 31, 22, 45, 10).getTime();
  expect(scheduledTime("2026-12-31", "22:44", now)).toBe(new Date(2027, 0, 1, 22, 44).getTime());
  expect(scheduledTime("2026-12-31", "23:05", now)).toBe(new Date(2026, 11, 31, 23, 5).getTime());
  expect(scheduledTime("2026-12-30", "23:04", now)).toBeNull();
  expect(scheduledTime("2027-02-31", "23:04", now)).toBeNull();
  expect(scheduledTime("2027-01-01", "", now)).toBeNull();
  expect(localClock(now + 3 * 3600000)).toEqual({ date: "2027-01-01", time: "01:45" });
});

test("定时对话框沿用四档快捷时间，附件可单独改期、取消和立即发送", () => {
  const props = { at: Date.now() + 3600000, text: "", busy: false, schedule: async () => true, files: [attachmentMeta(new File(["x"], "项目.md"))] };
  const html = withOrigin(() => renderToStaticMarkup(<DaemonProvider>
    <SendDialog {...props} limit={12000} close={() => {}}/>
    <ScheduledSend {...props} cancel={() => {}}/>
  </DaemonProvider>));
  for (const label of ["30 分钟", "1 小时", "3 小时", "5 小时", "项目.md", "立即发送", "取消定时发送"]) expect(html).toContain(label);
  expect(html).not.toContain('type="submit"');
  expect(html).not.toContain("disabled");
});

test("分栏允许嵌套、移动及持久恢复，不能重复打开本会话或同一任务", () => {
  const top = insertPane("", "", "b", "right");
  const bottom = insertPane(top, "b", "c", "bottom");
  const moved = insertPane(bottom, "", "c", "left");
  expect(paneIds(bottom)).toEqual(["", "b", "c"]);
  expect(paneIds(moved)).toEqual(["c", "", "b"]);
  expect(insertPane(moved, "b", "b", "top")).toBe(moved);
  expect(insertPane(moved, "b", "", "top")).toBe(moved);
  expect(readPanes(JSON.stringify(moved), "a")).toEqual(moved);
  expect(readPanes(JSON.stringify(moved), "b")).toBe("");
  expect(readPanes('{"horizontal":true,"ratio":0.5,"first":"","second":""}', "a")).toBe("");
  expect(readPanes("bad", "a")).toBe("");
  expect(dropEdge(.2, .5)).toBe("left");
  expect(dropEdge(.8, .5)).toBe("right");
  expect(dropEdge(.5, .2)).toBe("top");
  expect(dropEdge(.5, .8)).toBe("bottom");
  expect(dropEdge(.5, .5)).toBeUndefined();
});

test("保留多轮提问及答复，普通补充和旧历史不丢字", () => {
  const question = "原问题「引用」\n还有什么？";
  expect(replyText("问题「" + question + "」\n答复「第二段「回答」」", question)).toBe("第二段「回答」");
  expect(replyText("问题「原文」\n答复「引用」")).toBe("问题「原文」\n答复「引用」");
  expect(replyText("仅上传附件", question)).toBe("仅上传附件");
  expect(replyText("", question)).toBe("");
});

test("文件入口仅对已授权且可编辑的项目显示，不向旧主机、陌生项目或等待审批的任务开放", () => {
  const project = { id: "p", name: "示例" };
  const options = { capabilities: { files: true }, projectError: false, projects: [project] } as MissionOptions;
  const done = { request: { projectId: "p" }, status: "passed" } as Mission;
  expect(workspaceProject(options, "p")).toEqual(project);
  expect(workspaceProject(options, "p", done)).toEqual(project);
  expect(workspaceProject(options, null)).toBeUndefined();
  expect(workspaceProject(undefined, "p")).toBeUndefined();
  expect(workspaceProject({ ...options, capabilities: { ...options.capabilities, files: false } }, "p")).toBeUndefined();
  expect(workspaceProject({ ...options, projectError: true }, "p")).toBeUndefined();
  expect(workspaceProject(options, "other", done)).toBeUndefined();
  expect(workspaceProject(options, "p", { ...done, status: "paused", waiting: "operation" })).toBeUndefined();
  expect(workspaceProject(options, "p", { ...done, status: "scheduled" })).toBeUndefined();
  expect(workspaceProject(options, "p", { ...done, status: "cancelled" })).toBeUndefined();
  expect(workspaceProject(options, "p", { ...done, invitedBy: "other" })).toBeUndefined();
});

test("工作区按相对路径列目录、递归查找和只读预览，不在首次打开时读取文件正文", async () => {
  const requests: unknown[] = [];
  const client = withOrigin(() => createBrowserDaemon({
    fetch: (async (path, init) => {
      expect(path).toBe("/api/missions/workspace");
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return Response.json(body.read ? { text: "示例" } : { entries: ["src/main.ts"], truncated: false });
    }) as typeof fetch,
  }));
  await client.missionWorkspace({ projectId: "p", path: "" });
  await client.missionWorkspace({ projectId: "p", path: "src" });
  await client.missionWorkspace({ projectId: "p", query: "main" });
  const doc = await client.missionWorkspace({ projectId: "p", path: "src/main.ts", read: true });
  expect(requests).toEqual([
    { projectId: "p", path: "" }, { projectId: "p", path: "src" }, { projectId: "p", query: "main" },
    { projectId: "p", path: "src/main.ts", read: true },
  ]);
  expect(doc.text).toBe("示例");
  const html = withOrigin(() => renderToStaticMarkup(<DaemonProvider>
    <WorkspaceDock project={{ id: "p", name: "Demo" }} pane="" close={() => {}} busy={false}/>
  </DaemonProvider>));
  expect(html).toContain("资源管理器");
  expect(html).toContain("筛选文件");
  expect(html).toContain("选择文件以预览");
  expect(html).not.toContain("textarea");
});

test("项目 @ 与原有暂存候选兼容，空格路径沿用原版引号，不显示越界路径", () => {
  const files = workspacePaths(["src/", "src/a b.ts", "src/a b.ts", "../secret", "/etc/file", ".env", "src/.env.local", "C:/Users/file"]);
  expect(files).toEqual(["src/", "src/a b.ts"]);
  expect(matchCommands("看看 @src/", [], ["notes.md", ...files]).map(item => item.name)).toEqual(files);
  expect(outMention("看看", "src/a b.ts")).toBe('看看 @"src/a b.ts" ');
  expect(outMention("内容\n", "src/main.ts")).toBe("内容\n@src/main.ts ");
  expect(outMention("", "notes.md")).toBe("@notes.md ");
});
