import { useEffect, useState } from "react";
import type { PortraitProbeView } from "@you-brain/core/http/types.js";

import { BrowserDaemonError } from "../../api/client.js";
import { Button } from "../../components/button.js";
import { Chip } from "../../components/chip.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";

/** 批量操作在 busy 里的占位 id，不会和题号（p01…）重名。 */
const ALL = "*";

export function PortraitProbes() {
  const { t, client, reload } = useDaemon();
  const { push } = useToast();
  const [rows, setRows] = useState<PortraitProbeView[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; action: "keep" | "drop" } | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  useEffect(() => {
    let alive = true;
    setListError(null);
    void client
      .portraitProbes()
      .then((body) => {
        if (!alive) return;
        setRows(body.probes);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setRows([]);
        setListError(caught instanceof BrowserDaemonError ? caught.message : t("loadFailed"));
      });
    return () => {
      alive = false;
    };
  }, [client, t]);

  async function act(probe: PortraitProbeView, action: "keep" | "drop"): Promise<void> {
    if (busy !== null) return;
    setBusy({ id: probe.id, action });
    try {
      const result = await client.reviewPortraitProbe({ id: probe.id, action });
      setRows(result.probes);
      push({
        message: t(action === "keep" ? "probeKept" : "probeDropped"),
        tone: action === "keep" ? "success" : "info",
      });
      void reload("status");
    } catch (caught: unknown) {
      const message =
        caught instanceof BrowserDaemonError && caught.message !== "" ? caught.message : t("actionFailed");
      push({ message, tone: "danger" });
    } finally {
      setBusy(null);
    }
  }

  async function dropAll(): Promise<void> {
    if (busy !== null || rows.length === 0) return;
    const ids = rows.map((probe) => probe.id);
    setBusy({ id: ALL, action: "drop" });
    try {
      const result = await client.reviewPortraitProbe({ ids, action: "drop" });
      setRows(result.probes);
      push({ message: t("probeDroppedAll", { count: String(ids.length) }), tone: "info" });
      void reload("status");
    } catch (caught: unknown) {
      const message =
        caught instanceof BrowserDaemonError && caught.message !== "" ? caught.message : t("actionFailed");
      push({ message, tone: "danger" });
    } finally {
      setBusy(null);
      setConfirmAll(false);
    }
  }

  if (rows.length === 0 && listError === null) return null;

  return (
    <section className="portrait-block portrait-corrections" aria-label={t("probeTitle")}>
      <div className="portrait-kicker-row">
        <p className="portrait-kicker">{t("probeTitle")}</p>
        <Chip tone={rows.length > 0 ? "warn" : "neutral"}>{rows.length}</Chip>
      </div>
      <p className="portrait-note">{t("probeHint")}</p>
      {listError ? <p className="portrait-note">{listError}</p> : null}
      {rows.length > 1 ? (
        <div className="portrait-correction-actions portrait-probe-bulk">
          {confirmAll ? (
            <>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={busy?.id === ALL}
                disabled={busy !== null}
                onClick={() => {
                  void dropAll();
                }}
              >
                {t("probeDropAllConfirm", { count: String(rows.length) })}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setConfirmAll(false);
                }}
              >
                {t("probeDropAllCancel")}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy !== null}
              onClick={() => {
                setConfirmAll(true);
              }}
            >
              {t("probeDropAll")}
            </Button>
          )}
        </div>
      ) : null}
      {rows.length > 0 ? (
        <ul className="portrait-correction-list">
          {rows.map((probe) => {
            const busyAction = busy?.id === probe.id ? busy.action : null;
            return (
              <li key={probe.id} className="portrait-correction">
                <div className="portrait-correction-head">
                  <span className="portrait-correction-section">
                    {probe.id}
                    {probe.day ? ` · ${probe.day}` : ""}
                  </span>
                  <Chip tone="neutral">
                    {t(probe.layer === "coding" ? "probeLayerCoding" : "probeLayerPersona")}
                  </Chip>
                </div>
                <p className="portrait-correction-text">{probe.situation}</p>
                <p className="portrait-note">
                  {t("probeExpect")}
                  {probe.expect}
                </p>
                <div className="portrait-correction-actions">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={busyAction === "keep"}
                    disabled={busy !== null}
                    onClick={() => {
                      void act(probe, "keep");
                    }}
                  >
                    {t("probeKeep")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    loading={busyAction === "drop"}
                    disabled={busy !== null}
                    onClick={() => {
                      void act(probe, "drop");
                    }}
                  >
                    {t("probeDrop")}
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
