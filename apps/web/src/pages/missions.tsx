import { bindHerdrNotices } from "../lib/herdr-notices.js";
import { almaFolderPicker } from "../lib/alma-folder.js";
import { useDeckTheme } from "../lib/use-deck-theme.js";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Spinner } from "../components/spinner.js";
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
      <header>
        <div className="ms-access-title">
          <Icon name="shield" size={22} />
          <h2>{t("手机授权", "Phone access")}</h2>
        </div>
        <button type="button" disabled={busy} onClick={reload}>
          <Icon name="refresh" size={15} />
          {t("刷新手机申请", "Refresh requests")}
        </button>
      </header>
      <p>
        {t(
          "在手机上申请授权，刷新后核对两端的 8 位识别码。申请在 5 分钟内有效。",
          "Request access on your phone, then refresh and match the 8-character code on both devices within five minutes.",
        )}
      </p>
      <p className="ms-permission">
        {t(
          "授权后，该手机可通过 U-Brain 加密隧道访问本机 Alma 的全部工作区、模型、文件和 Herdr 终端。",
          "Authorized phones can access all Alma workspaces, models, files and Herdr terminals on this computer over the encrypted U-Brain tunnel.",
        )}
      </p>
      {phones.map((p) => (
        <section key={p.id} className="ms-card">
          <b>{p.name}</b> <code>{p.id.slice(0, 8)}</code>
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
            <button type="button" className="ms-revoke" disabled={busy} onClick={() => void decide(p.id, false, false)}>
              {p.enabled ? t("撤销手机授权", "Revoke access") : t("拒绝", "Decline")}
            </button>
          </div>
        </section>
      ))}
      {!options && <div className="ms-access-empty" role="status"><Spinner />{t("正在读取申请…", "Loading requests…")}</div>}
      {options && !phones.length && (
        <div className="ms-access-empty">
          <Icon name="link" size={22} />
          <span>{t("暂无已授权或待核对的手机", "No authorized or pending phones")}</span>
        </div>
      )}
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
  /** The Web deck has a shared toolbar. Standalone GPUI views draw their own. */
  toolbar?: HTMLElement | null;
}) {
  const { client } = useDaemon();
  const active = usePageActive();
  const t = useText();
  const [tab, select] = useState<"alma" | "phones">("alma");
  const [origin, connect] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  useDeckTheme(frame, origin, true);
  // Browser tabs do not share the desktop popup's BroadcastChannel.
  const desktopNotices = !!window.__TAURI__?.core?.invoke && typeof BroadcastChannel === "function";
  // Keep listening while another deck tab or the phone settings are visible.
  useEffect(() => {
    const iframe = frame.current;
    if (!desktopNotices || !origin || !iframe) return;
    return bindHerdrNotices(iframe, origin, client, () => select("alma"));
  }, [desktopNotices, origin, client]);
  const [attempt, retry] = useState(0);
  const [connectionFailure, report] = useState("");
  const [folderError, setFolderError] = useState<"unavailable" | "failed" | null>(null);
  const [options, configure] = useState<MissionOptions>();
  const [request, refresh] = useState(0);
  const [phoneFailure, reportPhone] = useState("");
  const reload = () => refresh((n) => n + 1);

  useEffect(() => {
    const iframe = frame.current;
    if (!origin || !iframe || !active || tab !== "alma") return;
    const open = window.__TAURI__?.dialog?.open;
    const picker = almaFolderPicker(iframe, origin, open && (() => {
      setFolderError(null);
      return open({ directory: true, multiple: false });
    }), setFolderError);
    window.addEventListener("message", picker.receive);
    iframe.addEventListener("load", picker.cancel);
    return () => {
      window.removeEventListener("message", picker.receive);
      iframe.removeEventListener("load", picker.cancel);
      picker.cancel();
    };
  }, [origin, active, tab]);

  useEffect(() => {
    if (!active || tab !== "phones") return;
    let current = true;
    reportPhone("");
    void client.missionOptions()
      .then((result) => { if (current) configure(result); })
      .catch((e) => { if (current) reportPhone(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  }, [active, tab, client, request]);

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

  const onPhones = tab === "phones";
  const failure = onPhones ? phoneFailure : connectionFailure;
  const accessLabel = onPhones ? t("返回 Alma", "Back to Alma") : t("手机授权", "Phone access");
  const nativeLabel = t("打开原生窗口", "Open native window");
  const reconnectLabel = t("重新连接", "Reconnect");
  const tools = (
    <nav className="ms-tools" aria-label={t("Alma 操作", "Alma controls")}>
      {props.onBack && (
        <button type="button" onClick={props.onBack}>
          <Icon name="chevron-left" size={16} />{t("返回", "Back")}
        </button>
      )}
      <button type="button" className="ms-access" aria-label={accessLabel} title={accessLabel}
        onClick={() => { report(""); select(onPhones ? "alma" : "phones"); }}>
        <Icon name={onPhones ? "chevron-left" : "shield"} size={16} />
        <span>{accessLabel}</span>
      </button>
      {!onPhones && origin && (
        <>
          <button type="button" className="ms-native" title={nativeLabel} aria-label={nativeLabel}
            onClick={() => void client.openAlma?.(true).catch((e) => report(String(e)))}>
            <Icon name="external-link" size={16} /><span>{nativeLabel}</span>
          </button>
          <button type="button" title={reconnectLabel} aria-label={reconnectLabel}
            onClick={() => { connect(""); retry((n) => n + 1); }}>
            <Icon name="refresh" size={16} />
          </button>
        </>
      )}
    </nav>
  );
  return (
    <div className="ms-alma-shell">
      {props.toolbar === undefined ? tools : props.toolbar && active && createPortal(tools, props.toolbar)}
      {origin && (
        <iframe
          ref={frame}
          title="Alma"
          src={origin + (desktopNotices ? "/?ubrain-herdr=1" : "/")}
          hidden={tab !== "alma"}
          allow="clipboard-read; clipboard-write; microphone; fullscreen"
          referrerPolicy="origin"
        />
      )}
      {folderError && !onPhones && (
        <div role="alert" className="ms-inline-error">
          <Icon name="alert-circle" size={20} />
          {folderError === "unavailable"
            ? t("请在 U-Brain 桌面端或 Alma 原生窗口选择本机目录。", "Choose a local folder in U-Brain desktop or the native Alma window.")
            : t("无法打开文件夹选择器，请重试。", "Could not open the folder picker. Please try again.")}
          <button type="button" className="button" onClick={() => setFolderError(null)}>{t("关闭", "Close")}</button>
        </div>
      )}
      {failure && (
        <div role="alert" className={origin && !onPhones ? "ms-inline-error" : "ms-connect"}>
          <Icon name="alert-circle" size={22} />
          <div>
            <strong>{onPhones ? t("无法读取手机申请", "Could not load phone requests") : t("未能连接 Alma", "Could not connect to Alma")}</strong>
            <p>{failure}</p>
          </div>
          <button type="button" className="button primary" onClick={() => {
            report("");
            if (onPhones) reload();
            else retry((n) => n + 1);
          }}>
            <Icon name="refresh" size={15} />{t("重试", "Retry")}
          </button>
        </div>
      )}
      {!origin && !failure && !onPhones && (
        <div className="ms-connect" role="status"><Spinner />{t("正在启动 Alma…", "Starting Alma…")}</div>
      )}
      {onPhones && !failure && <PhoneAccess options={options} reload={reload} />}
    </div>
  );
}
