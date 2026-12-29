import { SqliteStore } from "./src/store/index.js";
import { createEvent } from "@you-brain/protocol";
const db = new SqliteStore(":memory:");
const event = (n: number) =>
  createEvent({
    type: "topic.created",
    data: { topicId: "topic-" + n, name: "Alpha", aliases: [] },
    device: "dev-a",
    ts: "2026-07-01T00:00:00.000Z",
    seq: n + 1,
  });
const seed = (events: ReturnType<typeof event>[]) =>
  db.replaceDerived({ topics: [], sessions: [], todos: [], conclusions: [], events });
seed(Array.from({ length: 20000 }, (_, i) => event(i)));
function bench(name: string, n: number, fn: (i: number) => void) {
  Bun.gc(true);
  const start = performance.now(), c = process.cpuUsage(), m = process.memoryUsage().rss;
  for (let i = 0; i < n; i++) fn(i);
  const d = process.cpuUsage(c);
  console.log(
    name,
    Math.round(performance.now() - start),
    Math.round((d.user + d.system) / 1000),
    Math.round((process.memoryUsage().rss - m) / 1024),
  );
}
console.log("scenario elapsed_ms cpu_ms rss_delta_KiB");
bench("cold", 1, () => db.listEvents());
bench("idle", 1000, () => db.listEvents());
bench("view", 500, () => db.listEventsByType(["portrait.correction", "portrait.correction_applied"]));
bench("sync", 100, (i) => {
  seed([event(20000 + i)]);
  db.listEvents();
});
db.close();
