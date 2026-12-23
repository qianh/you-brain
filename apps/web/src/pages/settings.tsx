import { useEffect, useRef, useState } from "react";

import { Button } from "../components/button.js";
import { Dialog } from "../components/dialog.js";
import { EmptyState } from "../components/empty.js";
import { Page, PageHeader } from "../components/page.js";
import { SkeletonRow } from "../components/skeleton.js";
import { useDelayed } from "../components/use-delayed.js";
import { useDaemon } from "../daemon-context.js";
import { prefs } from "../lib/prefs.js";
import { MEMORY_TAB_KEY, settingsSectionTarget, type SettingsSection } from "../lib/route.js";
import { useRoute } from "../router.js";
import { PortraitPage } from "./portrait.js";
import { AccountSection } from "./settings/account.js";
import { AppearanceSection } from "./settings/appearance.js";
import { CaptureSection } from "./settings/capture.js";
import { IntegrationsSection } from "./settings/integrations.js";
import { AgentsSection } from "./settings/agents.js";
import { NetworkSection } from "./settings/network.js";
import { settingsNavItem } from "./settings/meta.js";
import { ModelSection } from "./settings/model.js";
import { SettingsNav } from "./settings/nav.js";
import { SaveBar } from "./settings/save-bar.js";
import { useSettingsDraft } from "./settings/use-draft.js";
import { useLeaveGuard } from "./settings/use-leave-guard.js";

export function SettingsPage() {
  const { t, config, error: loadError, reload } = useDaemon();
  const { location, navigate } = useRoute();
  const section = location.section;
  const draftApi = useSettingsDraft();
  const { draft, rolesDraft, dirty, busy, error, save, revert } = draftApi;
  const mainRef = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState<string | null>(null);
  const { allowNext } = useLeaveGuard(dirty, setPending);
  const pendingLoad = !draft || !rolesDraft;
  const showSkeleton = useDelayed(pendingLoad && !loadError, 150);

  async function saveChanges(destination: string | null = null) {
    if (busy) return;
    const saved = await save();
    setPending(null);
    if (saved && destination) {
      allowNext();
      navigate(destination);
    } else if (!saved) {
      requestAnimationFrame(() => mainRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
    }
  }

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [section]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      if (dirty && !pending) void saveChanges();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dirty, save, busy, pending]);

  const openSection = (next: SettingsSection): void => {
    let stored: string | null = null;
    try { stored = prefs.getItem(MEMORY_TAB_KEY); } catch { /* 读不到就按没记过。 */ }
    navigate(settingsSectionTarget(next, stored));
  };

  const confirmLeave = (): void => {
    const href = pending;
    if (!href) return;
    setPending(null);
    revert();
    allowNext();
    navigate(href);
  };

  const meta = settingsNavItem(section);

  return (
    <Page>
      <div className={section === "portrait" ? "settings-page is-portrait" : "settings-page"}>
        <PageHeader title={t("settings")} description={t("settingsLead")} />
        <div className="settings-layout">
          <SettingsNav section={section} onOpen={openSection} />
          <div
            id="settings-panel"
            role="tabpanel"
            aria-label={t(meta.label)}
            ref={mainRef}
            className={["settings-main", dirty ? "has-dirty" : ""]
              .filter(Boolean)
              .join(" ")}
          >
            {pendingLoad ? (
              loadError ? (
                <EmptyState
                  icon="alert-circle"
                  title={t("settingsLoadTitle")}
                  description={loadError || t("settingsLoadBody")}
                  action={<Button onClick={() => void reload()}>{t("retry")}</Button>}
                />
              ) : showSkeleton ? (
                <div className="card" aria-hidden="true">
                  <SkeletonRow />
                  <SkeletonRow />
                  <SkeletonRow />
                </div>
              ) : (
                <div className="settings-hold" />
              )
            ) : draft && rolesDraft ? (
              <>
                <header className="settings-section-head">
                  <h2>{t(meta.label)}</h2>
                  <p>{t(meta.hint)}</p>
                </header>
                <SectionBody section={section} draftApi={draftApi} savedProvider={config?.llm.provider ?? draft.llm.provider} />
              </>
            ) : null}
            {dirty ? (
              <SaveBar
                container={mainRef}
                busy={busy}
                error={error}
                onRevert={() => {
                  setPending(null);
                  revert();
                }}
                onSave={() => void saveChanges()}
              />
            ) : null}
          </div>
        </div>
      </div>
      <Dialog
        open={pending !== null}
        title={t("settingsDirty")}
        initialFocus="cancel"
        onClose={() => { if (!busy) setPending(null); }}
        footer={
          <>
            <Button variant="ghost" disabled={busy} data-cancel="" onClick={() => setPending(null)}>{t("settingsStay")}</Button>
            <Button variant="danger" disabled={busy} onClick={confirmLeave}>{t("settingsDiscard")}</Button>
            <Button variant="primary" loading={busy} onClick={() => void saveChanges(pending)}>{t("settingsSaveLeave")}</Button>
          </>
        }
      />
    </Page>
  );
}

function SectionBody({
  section,
  draftApi,
  savedProvider,
}: {
  section: SettingsSection;
  draftApi: ReturnType<typeof useSettingsDraft>;
  savedProvider: string;
}) {
  const { draft, rolesDraft } = draftApi;
  if (!draft || !rolesDraft) return null;
  if (section === "account") {
    return <AccountSection />;
  }
  if (section === "model") {
    return (
      <ModelSection
        draft={draft}
        savedProvider={savedProvider}
        issues={draftApi.issues}
        apiKey={draftApi.apiKey}
        replacingKey={draftApi.replacingKey}
        stored={draftApi.storedKeys.has(draft.llm.provider)}
        onDraft={draftApi.editDraft}
        onApiKey={draftApi.editApiKey}
        onReplace={() => draftApi.setReplacingKey(true)}
        onStored={draftApi.markKeyStored}
      />
    );
  }
  if (section === "capture") {
    return (
      <CaptureSection
        draft={draft}
        roles={rolesDraft}
        issues={draftApi.issues}
        onDraft={draftApi.editDraft}
        onRoles={draftApi.editRoles}
      />
    );
  }
  if (section === "portrait") {
    return <PortraitPage embedded />;
  }
  if (section === "integrations") {
    return <IntegrationsSection draft={draft} onDraft={draftApi.editDraft} />;
  }
  if (section === "agents") {
    return <AgentsSection />;
  }
  if (section === "network") {
    return <NetworkSection />;
  }
  return <AppearanceSection onAppearance={draftApi.persistAppearance} />;
}
