// Port of Alma e41fc31 electron/board/board.ts (MIT, LICENSE.alma).
// Copyright (c) 2025–2026 yetone. MissionStore owns the data and a mission
// takes the place of each herdr pane. No project-side configuration is read.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MissionChoiceSchema, MissionError, type Mission, type MissionChoice, type MissionRecord } from "./types.js";
import { assertClean } from "./agent.js";
import type { MissionStore } from "./store.js";

const columns = ["todo", "doing", "review", "done"] as const;
type Column = typeof columns[number];
export const BoardCommandSchema = z.strictObject({
  action: z.enum(["list", "create", "settings", "delete", "add", "edit", "move", "remove", "run"]),
  id: z.string().uuid().optional(), version: z.number().int().positive().optional(),
  card: z.string().uuid().optional(), column: z.enum(columns).optional(), index: z.number().int().min(0).optional(),
  name: z.string().trim().min(1).max(100).optional(), parallel: z.number().int().min(0).max(20).optional(),
  projectId: z.string().min(1).max(512).optional(), mobile: z.boolean().optional(),
  title: z.string().trim().min(1).max(200).optional(), body: z.string().trim().max(9500).optional(),
  choice: MissionChoiceSchema.nullable().optional(),
});
export type BoardCommand = z.infer<typeof BoardCommandSchema>;
export interface MissionCard {
  id: string; title: string; body: string; column: Column;
  mission?: string; error?: string; needsYou?: boolean; lastReply?: string; updated: number;
}
export interface MissionBoard {
  id: string; name: string; projectId: string; version: number; parallel: number;
  mobile: boolean; choice?: MissionChoice; cards: MissionCard[];
}
type Origin = { grant: string; device: string };
export type StoredBoard = MissionBoard & { creators: Record<string, Origin> };
export type BoardAccess = Origin & { allowed: (project: string) => boolean };
type Host = {
  get: (id: string) => MissionRecord; current: () => boolean; ready: () => boolean;
  start: (board: StoredBoard, card: MissionCard, prompt: string) => Promise<Mission>;
};
function place(board: MissionBoard, card: MissionCard, column: Column, index?: number) {
  board.cards = board.cards.filter(c => c.id !== card.id);
  const rows = board.cards.filter(c => c.column === column);
  const before = rows[index ?? rows.length];
  card.column = column;
  card.updated = Date.now();
  board.cards.splice(before ? board.cards.indexOf(before) : board.cards.length, 0, card);
}

function prompt(board: MissionBoard, card: MissionCard) {
  const others = board.cards.filter(c => c !== card && c.column !== "done")
    .map(c => [c.id, c.column, c.title].join(" · ")).join("\n").slice(0, 1500);
  return [board.name + " · " + board.id,
    "进行中 · " + card.id, others && "同看板的其他未完成卡片（仅作背景）\n" + others].filter(Boolean).join("\n\n");
}

export class MissionBoards {
  private readonly busy = new Set<string>();
  constructor(private readonly store: MissionStore) {}
  private refresh(board: StoredBoard, host: Host, latest: (id: string) => string) {
    for (const card of board.cards) {
      if (!card.mission || card.column === "todo" || card.column === "done") continue;
      const id = latest(card.mission);
      if (id !== card.mission) { card.mission = id; board.version++; }
      const run = host.get(card.mission);
      const live = ["running", "paused", "scheduled"].includes(run.status);
      const next = live ? "doing" : "review";
      const lastReply = live ? "" : (run.answer || run.sprints.at(-1)?.attempts.at(-1)?.answer || run.message).slice(0, 1500);
      if (next !== card.column || !!card.needsYou !== run.needsInput || lastReply !== (card.lastReply ?? "")) {
        card.column = next;
        card.needsYou = run.needsInput;
        card.lastReply = lastReply;
        card.updated = Date.now();
        board.version++;
      }
    }
  }
  private async launch(board: StoredBoard, card: MissionCard, host: Host) {
    try {
      const run = await host.start(board, card, prompt(board, card));
      card.mission = run.id;
      delete card.error;
      delete card.lastReply;
      place(board, card, "doing");
    } catch (e) {
      card.error = e instanceof MissionError ? e.message : "未能启动，请检查项目和模型设置";
      place(board, card, "todo", 0);
    }
    board.version++;
  }
  async update(owner: string, host: Host, input?: BoardCommand, phone?: BoardAccess): Promise<{ boards: MissionBoard[] }> {
    if (this.busy.has(owner)) {
      if (!input) return { boards: [] };
      throw new MissionError("看板正在更新，请稍后重试");
    }
    this.busy.add(owner);
    try {
      const cmd = input && BoardCommandSchema.parse(input);
      if (cmd) assertClean(cmd);
      const boards = this.store.boards(owner);
      const visible = (b: MissionBoard) => !phone || (b.mobile && phone.allowed(b.projectId));
      const board = boards.find(b => b.id === cmd?.id && visible(b));
      const save = (b: StoredBoard) => {
        if (!host.current()) throw new MissionError("执行账户已切换");
        this.store.saveBoard(owner, b);
      };
      if (boards.length) {
        const latest = this.store.boardContinuations(owner);
        for (const b of boards.filter(visible)) {
          const version = b.version;
          this.refresh(b, host, latest);
          if (b.version !== version) save(b);
        }
      }
      if (cmd && cmd.action !== "list") {
        if (cmd.action === "create") {
          if (!cmd.name || !cmd.projectId || phone && !phone.allowed(cmd.projectId)) throw new MissionError("请选择工作区并填写看板名称");
          if (boards.length >= 100) throw new MissionError("看板数量已达上限");
          const added: StoredBoard = {
            id: randomUUID(), name: cmd.name, projectId: cmd.projectId, parallel: cmd.parallel ?? 5, cards: [],
            version: 1, creators: {}, mobile: !!phone || !!cmd.mobile, ...(cmd.choice && { choice: cmd.choice }),
          };
          boards.unshift(added);
          save(added);
        } else {
          if (!board || cmd.version !== board.version) throw new MissionError("看板已变化或无权访问，请刷新");
          const card = board.cards.find(c => c.id === cmd.card);
          if (cmd.action === "delete") {
            this.store.removeBoard(owner, board.id);
            boards.splice(boards.indexOf(board), 1);
          } else if (cmd.action === "settings") {
            if (cmd.name) board.name = cmd.name;
            if (cmd.parallel !== undefined) board.parallel = cmd.parallel;
            if (cmd.mobile !== undefined && !phone) board.mobile = cmd.mobile;
            if (cmd.choice) board.choice = cmd.choice;
            else if (cmd.choice === null) delete board.choice;
          } else if (cmd.action === "add") {
            if (!cmd.title || board.cards.length >= 200) throw new MissionError("请填写卡片标题，每个看板最多 200 张卡片");
            const c: MissionCard = { id: randomUUID(), title: cmd.title, body: cmd.body || "", column: "todo", updated: Date.now() };
            board.cards.push(c);
            if (phone) board.creators[c.id] = { grant: phone.grant, device: phone.device };
            if (cmd.column === "doing") await this.launch(board, c, host);
            else if (cmd.column) place(board, c, cmd.column);
          } else {
            if (!card) throw new MissionError("未找到卡片");
            const live = card.mission && ["running", "paused", "scheduled"].includes(host.get(card.mission).status);
            if (cmd.action === "remove") {
              board.cards.splice(board.cards.indexOf(card), 1);
              delete board.creators[card.id];
            } else if (cmd.action === "edit") {
              if (cmd.title) card.title = cmd.title;
              if (cmd.body !== undefined) card.body = cmd.body;
              delete card.error;
              if (phone) board.creators[card.id] = { grant: phone.grant, device: phone.device };
            } else {
              const to = cmd.action === "run" ? "doing" : cmd.column;
              if (!to) throw new MissionError("需要目标列");
              if (live && to !== "doing") throw new MissionError("请先在会话中完成或停止任务");
              delete card.error;
              if (to === "doing" && !live) {
                if (phone) board.creators[card.id] = { grant: phone.grant, device: phone.device };
                await this.launch(board, card, host);
              } else place(board, card, to, cmd.index);
            }
          }
          if (cmd.action !== "delete") { board.version++; save(board); }
        }
      }
      for (const b of boards.filter(visible)) {
        // Only a scheduler tick or an intentional change starts queued work.
        if (cmd && (cmd.action === "list" || b !== board)) continue;
        while (b.cards.filter(c => c.column === "doing").length < b.parallel && host.ready()) {
          const next = b.cards.find(c => c.column === "todo" && !c.error);
          if (!next) break;
          await this.launch(b, next, host);
          save(b);
        }
      }
      if (!host.current()) throw new MissionError("执行账户已切换");
      return { boards: boards.filter(visible).map(({ creators, ...b }) => ({
        ...b, cards: b.cards.map(card => {
          if (!phone || !card.mission) return card;
          const m = host.get(card.mission);
          if (m.request.mobile && !m.localOnly && !m.invitedBy && m.request.projectId === b.projectId &&
              !m.requiresLibrary && !m.request.accessLibrary) return card;
          const { mission, lastReply, needsYou, ...hidden } = card;
          return hidden;
        }),
      })) };
    } finally { this.busy.delete(owner); }
  }
}
