import type { ConsolidationStep } from "./steps.js";

/** 待办在来源会话发生后这么多天仍开着、也没被用户手动改过状态，就视为不再跟进。 */
export const TODO_EXPIRY_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 过期待办作废。会话里再次提起的事会被提炼成新待办，重新计时；
 * 用户手动设过状态的待办（userLocked）不动。
 */
export const todoExpiryStep: ConsolidationStep = {
  id: "todo_expiry",
  finalDayOnly: true,
  async run(ctx) {
    const cutoff = ctx.now().getTime() - TODO_EXPIRY_DAYS * DAY_MS;
    const expired = ctx.load().book.todos.filter((todo) => {
      if (todo.status !== "open" || todo.userLocked) return false;
      const since = Date.parse(todo.occurredAt ?? todo.ts);
      return Number.isFinite(since) && since < cutoff;
    });
    if (expired.length === 0) return;
    const items = expired.map((todo) => ({
      type: "todo.status_changed" as const,
      data: { todoId: todo.todoId, status: "dropped" as const, by: "auto" as const },
    }));
    if (ctx.emitMany) {
      await ctx.emitMany(items);
      return;
    }
    for (const item of items) await ctx.emit(item.type, item.data);
  },
};
