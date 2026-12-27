import { useEffect, useState } from "react";
import type { MissionOptions } from "@you-brain/core/http/types.js";
import { useDaemon } from "../daemon-context.js";
import { usePageActive } from "../page-active.js";
import { Icon } from "../components/icons.js";
import "./missions.css";

type Translate = (zh: string, en: string) => string;

function useText(): Translate {
  const { language } = useDaemon();
  return (zh, en) => (language === "en" ? en : zh);
}

function PhoneAccess({ options, reload }: { options: MissionOptions | undefined; reload: () => void }) {
  const { client } = useDaemon();
  const t = useText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const phones = options?.phones ?? [];

  async function decide(id: string, enabled: boolean, alma?: boolean) {
    setBusy(true);
    setError("");
    try {
      await client.missionIntegration({
        action: "phone",
        id,
        enabled,
        ...(alma !== undefined ? { alma } : {}),
      });
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ms-alma-shell-phones">
      <h3>{t("手机授权", "Phone access")}</h3>
      <p>
        {t(
          "在手机端申请授权后，点击下方刷新并核对两端 8 位识别码（申请 5 分钟有效）。授权后，该手机可通过 U-Brain 加密隧道访问本机 Alma 的全部工作区、模型、文件和 Herdr 终端。",
          "Request access from the phone, refresh and match the 8-character code within five minutes. Authorized phones can access Alma workspaces, models, files, and Herdr terminals on this computer over the encrypted U-Brain tunnel.",
        )}
      </p>
      <div className="ms-row">
        <button type="button" disabled={busy} onClick={reload}>
          {t("刷新手机申请", "Refresh requests")}
        </button>
      </div>
      {phones.map((p) => (
        <section key={p.id} className="ms-card">
          <b>
            {p.name} · <code>{p.id.slice(0, 8)}</code>
          </b>
          <p>
            {!p.enabled
              ? t("待核对", "Pending")
              : p.alma
                ? t("已授权完整 Alma", "Full Alma access enabled")
                : t("已配对，未开启 Alma 权限", "Paired, Alma access disabled")}
          </p>
          <div className="ms-row">
            {!p.enabled && (
              <button
                type="button"
                className="ms-primary"
                disabled={busy}
                onClick={() => void decide(p.id, true, true)}
              >
                {t("识别码一致，授权使用 Alma", "Codes match, allow Alma")}
              </button>
            )}
            {p.enabled && (p.alma || options?.capabilities.alma) && (
              <button type="button" disabled={busy} onClick={() => void decide(p.id, true, !p.alma)}>
                {p.alma
                  ? t("关闭完整 Alma 权限", "Revoke full Alma access")
                  : t("允许这台手机使用完整 Alma", "Allow full Alma access")}
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => void decide(p.id, false, false)}>
              {p.enabled ? t("撤销手机授权", "Revoke access") : t("拒绝", "Decline")}
            </button>
          </div>
        </section>
      ))}
      {!phones.length && <p>{t("暂无已授权或待核对的手机。", "No authorized or pending phones yet.")}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

// The shell owns navigation and per-phone Alma consent. Everything inside the frame
// (including onboarding, menus, split panes and the composer) is upstream Alma.
export default function Missions(props: {
  target?: { id: string } | null;
  onBack?: () => void;
  onClose?: () => void;
  reloadVersion?: number;
}) {
  const { client } = useDaemon();
  const active = usePageActive();
  const t = useText();
  const [tab, select] = useState<"alma" | "phones">("alma");
  const [origin, connect] = useState("");
  const [attempt, retry] = useState(0);
  const [failure, report] = useState("");
  const [options, configure] = useState<MissionOptions>();

  const reload = () =>
    void client
      .missionOptions()
      .then(configure)
      .catch((e) => report(e instanceof Error ? e.message : String(e)));

  useEffect(() => {
    if (active && tab === "phones") reload();
  }, [active, tab, client]);

  useEffect(() => {
    if (!active || tab !== "alma" || !client.openAlma) return;
    let current = true;
    report("");
    client
      .openAlma()
      .then(({ origin }) => {
        if (!current) return;
        if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Alma 服务地址无效");
        connect(origin);
      })
      .catch((e) => {
        if (current) report(e instanceof Error ? e.message : String(e));
      });
    return () => {
      current = false;
    };
  }, [client, active, tab, attempt, props.reloadVersion]);

  return (
    <div className="ms-alma-shell">
      <nav aria-label="Alma">
        {props.onBack && (
          <button className="ms-alma-back" onClick={props.onBack}>
            <Icon name="chevron-left" size={14} />
            {t("返回", "Back")}
          </button>
        )}
        <div className="ms-alma-seg">
          <button aria-pressed={tab === "alma"} onClick={() => select("alma")}>
            Alma
          </button>
          <button aria-pressed={tab === "phones"} onClick={() => select("phones")}>
            {t("手机授权", "Phone access")}
          </button>
        </div>
        <span className="ms-alma-spacer" />
        {tab === "alma" && origin && (
          <button
            className="ms-alma-action"
            onClick={() => void client.openAlma?.(true).catch((e) => report(String(e)))}
          >
            <Icon name="external-link" size={13} />
            {t("打开原生窗口", "Open native window")}
          </button>
        )}
        {tab === "alma" && origin && (
          <button
            className="ms-alma-action"
            onClick={() => {
              connect("");
              retry((n) => n + 1);
            }}
          >
            <Icon name="refresh" size={13} />
            {t("重新连接", "Reconnect")}
          </button>
        )}
      </nav>
      {origin && (
        <iframe
          title="Alma"
          src={origin + "/"}
          hidden={tab !== "alma"}
          allow="clipboard-read; clipboard-write; microphone; fullscreen"
          referrerPolicy="origin"
        />
      )}
      {failure && (
        <div role="alert">
          {failure}{" "}
          <button
            onClick={() => {
              report("");
              if (tab === "phones") reload();
              else retry((n) => n + 1);
            }}
          >
            {t("重试", "Retry")}
          </button>
        </div>
      )}
      {!origin && !failure && tab === "alma" && (
        <div role="status">{t("正在启动 Alma…", "Starting Alma…")}</div>
      )}
      {tab === "phones" && <PhoneAccess options={options} reload={reload} />}
    </div>
  );
}
