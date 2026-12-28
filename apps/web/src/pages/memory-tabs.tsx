import { createContext, useContext } from "react";
import { usePageActive } from "../page-active.js";
import { Segmented } from "../components/segmented.js";
import { useDaemon } from "../daemon-context.js";
import { prefs } from "../lib/prefs.js";
import { MEMORY_TAB_KEY } from "../lib/route.js";
import { useRoute } from "../router.js";

// Keep one tab strip mounted across lazy page switches, so the quota control
// never moves under the pointer while a page is loading.
export const MemoryTabsInHeader = createContext(false);

/**
 * 「记忆」入口下的分段：今日 / 话题册。点击时记住停留的分段，下次点顶部「记忆」直接回到这里。
 * 话题册的历史区（/topics/history）属于话题册，传 current="topics"。
 */
export function MemoryTabs({ current }: { current: "today" | "topics" | "items" }) {
  const { t, language } = useDaemon();
  const { navigate } = useRoute();
  const inHeader = useContext(MemoryTabsInHeader);
  const active = usePageActive();
  if (inHeader || !active) return null;
  return (
    <div className="memory-tabs">
      <Segmented
        label={t("navMemory")}
        value={current}
        options={[
          { value: "today", label: t("navToday") },
          { value: "topics", label: t("topicsBook") },
          { value: "items", label: language === "zh" ? "记忆条目" : "Remembered" },
        ]}
        onChange={(value) => {
          if (value === current) return;
          if (value === "items") { prefs.setItem(MEMORY_TAB_KEY, value); navigate("/memory-items"); return; }
          const next = value === "topics" ? "topics" : "today";
          prefs.setItem(MEMORY_TAB_KEY, next);
          navigate(next === "topics" ? "/topics" : "/today");
        }}
      />
    </div>
  );
}
