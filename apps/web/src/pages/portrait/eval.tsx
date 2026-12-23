import { useEffect, useState } from "react";
import type { PortraitEvalProbeView, PortraitEvalView } from "@you-brain/core/http/types.js";

import { BrowserDaemonError } from "../../api/client.js";
import { Button } from "../../components/button.js";
import { Chip } from "../../components/chip.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";

/** 上次保真评测里这一层答错的题：情境、本人反应、分身的回答和修正建议。 */
export function PortraitEval({ variant, onChanged }: { variant: string; onChanged?: () => void }) {
  const { t, client } = useDaemon();
  const { push } = useToast();
  const [report, setReport] = useState<PortraitEvalView | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; action: "adopt" | "drop" } | null>(null);
  const layer = variant === "coding" ? "coding" : "persona";

  useEffect(() => {
    let alive = true;
    setListError(null);
    void client
      .portraitEval()
      .then((body) => {
        if (alive) setReport(body.report);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setReport(null);
        setListError(caught instanceof BrowserDaemonError ? caught.message : t("loadFailed"));
      });
    return () => {
      alive = false;
    };
  }, [client, t]);

  async function act(probe: PortraitEvalProbeView, action: "adopt" | "drop"): Promise<void> {
    if (busy !== null) return;
    setBusy({ id: probe.id, action });
    try {
      const result = await client.portraitEvalAction({ id: probe.id, action });
      setReport(result.report);
      push({ message: t(action === "adopt" ? "probeEvalAdoptedToast" : "probeEvalDroppedToast"), tone: "success" });
      onChanged?.();
    } catch (caught: unknown) {
      const message =
        caught instanceof BrowserDaemonError && caught.message !== "" ? caught.message : t("actionFailed");
      push({ message, tone: "danger" });
    } finally {
      setBusy(null);
    }
  }

  if (report === null && listError === null) return null;
  const wrong = (report?.probes ?? []).filter(
    (probe) => probe.layer === layer && !probe.twin && probe.dropped === undefined,
  );

  return (
    <section className="portrait-block portrait-corrections" aria-label={t("probeEvalTitle")}>
      <div className="portrait-kicker-row">
        <p className="portrait-kicker">{t("probeEvalTitle")}</p>
        <Chip tone={wrong.length > 0 ? "warn" : "neutral"}>{wrong.length}</Chip>
      </div>
      {listError ? <p className="portrait-note">{listError}</p> : null}
      {report ? (
        <>
          <p className="portrait-meta-line">
            {t("probeEvalScore", {
              day: report.day,
              total: String(report.current.total),
              twin: String(report.current.twin),
              blank: String(report.current.blank),
              generic: String(report.current.generic),
            })}
          </p>
          {report.heldOut ? (
            <p className="portrait-meta-line">
              {t("probeEvalHeldOut", {
                total: String(report.heldOut.total),
                twin: String(report.heldOut.twin),
                blank: String(report.heldOut.blank),
                generic: String(report.heldOut.generic),
              })}
            </p>
          ) : null}
          <p className="portrait-note">{t("probeEvalHint")}</p>
        </>
      ) : null}
      {report && wrong.length === 0 ? <p className="portrait-note">{t("probeEvalNoneWrong")}</p> : null}
      {wrong.length > 0 ? (
        <ul className="portrait-correction-list">
          {wrong.map((probe) => {
            const busyAction = busy?.id === probe.id ? busy.action : null;
            const fix = probe.fix;
            return (
              <li key={probe.id} className="portrait-correction">
                <div className="portrait-correction-head">
                  <span className="portrait-correction-section">
                    {probe.id}
                    {probe.day ? ` · ${probe.day}` : ""}
                  </span>
                </div>
                <p className="portrait-correction-text">{probe.situation}</p>
                <p className="portrait-note">
                  {t("probeExpect")}
                  {probe.expect}
                </p>
                <p className="portrait-note">
                  {t("probeEvalAnswer")}
                  {probe.answer?.trim() || "—"}
                </p>
                {fix?.verdict === "drop" ? (
                  <p className="portrait-note">
                    {t("probeEvalFixDrop")}
                    {fix.reason}
                  </p>
                ) : null}
                {fix?.verdict === "rule" ? (
                  <>
                    <p className="portrait-correction-text">
                      {t("probeEvalFix")}
                      {fix.section ? `「${fix.section.replace(/^#+\s*/u, "")}」` : ""}
                      {fix.text}
                    </p>
                    {fix.targetLine ? (
                      <p className="portrait-note">
                        {t("proposalTarget")}
                        {fix.targetLine}
                      </p>
                    ) : null}
                    <p className="portrait-note">
                      {t("probeEvalReason")}
                      {fix.reason}
                    </p>
                    {fix.proposalId ? (
                      <p className="portrait-note">{t("probeEvalProposal", { id: fix.proposalId })}</p>
                    ) : null}
                    {fix.adopted ? (
                      <p className="portrait-note">{t("probeEvalAdoptedOn", { day: fix.adopted })}</p>
                    ) : null}
                  </>
                ) : null}
                <div className="portrait-correction-actions">
                  {probe.canAdopt ? (
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      loading={busyAction === "adopt"}
                      disabled={busy !== null}
                      onClick={() => {
                        void act(probe, "adopt");
                      }}
                    >
                      {t("probeEvalAdopt")}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant={fix?.verdict === "drop" ? "primary" : "ghost"}
                    size="sm"
                    loading={busyAction === "drop"}
                    disabled={busy !== null}
                    onClick={() => {
                      void act(probe, "drop");
                    }}
                  >
                    {t("probeEvalDrop")}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
