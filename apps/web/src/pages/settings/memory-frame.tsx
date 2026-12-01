import type { ReactNode } from "react";

import { Page, PageHeader } from "../../components/page.js";
import { useDaemon } from "../../daemon-context.js";
import { prefs } from "../../lib/prefs.js";
import { MEMORY_TAB_KEY, settingsSectionTarget } from "../../lib/route.js";
import { useRoute } from "../../router.js";
import { SettingsNav } from "./nav.js";

/**
 * 「记忆」放在设置里：今日 / 话题册 / 历史仍是各自的地址（深链接不变），
 * 外面套上设置页的标题和左侧导航，看起来就是设置里的一个分区。
 */
export function SettingsMemoryFrame({ topics = false, children }: { topics?: boolean; children: ReactNode }) {
  const { t } = useDaemon();
  const { navigate } = useRoute();
  return (
    <Page>
      <div className={topics ? "settings-page is-memory is-topics" : "settings-page is-memory"}>
        <PageHeader title={t("settings")} description={t("settingsLead")} />
        <div className="settings-layout">
          <SettingsNav
            section="memory"
            onOpen={(next) => {
              if (next === "memory") return;
              let stored: string | null = null;
              try { stored = prefs.getItem(MEMORY_TAB_KEY); } catch { /* 读不到就按没记过。 */ }
              navigate(settingsSectionTarget(next, stored));
            }}
          />
          <div id="settings-panel" role="tabpanel" className="settings-main">
            {children}
          </div>
        </div>
      </div>
    </Page>
  );
}
