import { useCallback, useEffect, useId, useRef, useState } from "react";

import type { ControlServerMessage, RdRemoteApp } from "@you-brain/core/deck/remote-desktop/types.js";

import { useDaemon } from "../daemon-context.js";
import { Button, IconButton } from "./button.js";
import { Icon } from "./icons.js";

let nextAppRequestId = 0;

export function RemoteAppPicker({
  channel,
  deviceName,
  onClose,
}: {
  channel: RTCDataChannel;
  deviceName: string;
  onClose: () => void;
}) {
  const { t } = useDaemon();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef<{ id: string; kind: "list" | "open"; timer: ReturnType<typeof setTimeout> } | null>(null);
  const [query, setQuery] = useState("");
  const [apps, setApps] = useState<RdRemoteApp[]>([]);
  const [pending, setPending] = useState<"list" | "open" | null>("list");
  const [error, setError] = useState<"list" | "open" | null>(null);

  const request = useCallback((appId?: string) => {
    if (requestRef.current) return;
    const kind = appId === undefined ? "list" : "open";
    const id = `web-${++nextAppRequestId}`;
    setError(null);
    setPending(kind);
    if (kind === "list") setApps([]);
    try {
      channel.send(JSON.stringify(appId === undefined ? { t: "apps.list", id } : { t: "apps.open", id, appId }));
    } catch {
      setError(kind);
      setPending(null);
      return;
    }
    const timer = setTimeout(() => {
      requestRef.current = null;
      setError(kind);
      setPending(null);
    }, 12_000);
    requestRef.current = { id, kind, timer };
  }, [channel]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    searchRef.current?.focus();
    const receive = (event: MessageEvent) => {
      if (!requestRef.current || typeof event.data !== "string") return;
      let msg: ControlServerMessage;
      try {
        msg = JSON.parse(event.data) as ControlServerMessage;
      } catch {
        return;
      }
      const current = requestRef.current;
      if (!msg || typeof msg !== "object" || !("id" in msg) || msg.id !== current.id) return;
      if (msg.t === "apps.list" && current.kind === "list" && Array.isArray(msg.apps)) {
        setApps((previous) => [...previous, ...msg.apps]);
        if (!msg.done) return;
      } else if (msg.t === "apps.open" && current.kind === "open") {
        onClose();
      } else if (msg.t === "apps.error") {
        setError(current.kind);
      } else {
        return;
      }
      clearTimeout(current.timer);
      requestRef.current = null;
      setPending(null);
    };
    channel.addEventListener("message", receive);
    channel.addEventListener("close", onClose);
    request();
    return () => {
      channel.removeEventListener("message", receive);
      channel.removeEventListener("close", onClose);
      if (requestRef.current) clearTimeout(requestRef.current.timer);
      requestRef.current = null;
      dialog.close();
    };
  }, [channel, onClose, request]);

  const term = query.trim().normalize("NFKC").toLowerCase();
  const results = apps.filter(({ name, alias }) =>
    name.normalize("NFKC").toLowerCase().includes(term) || alias.normalize("NFKC").toLowerCase().includes(term),
  );

  return (
    <dialog
      ref={dialogRef}
      className="dialog deck-rd-apps"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="dialog-head">
        <div>
          <h2 id={titleId}>{t("deckRdApps")}</h2>
          <p>{deviceName}</p>
        </div>
        <IconButton label={t("deckRdAppsClose")} onClick={onClose}>
          <Icon name="x" size={16} />
        </IconButton>
      </header>
      <div className="dialog-body">
        <input
          ref={searchRef}
          className="field-control"
          type="search"
          autoComplete="off"
          aria-label={t("deckRdAppsSearch")}
          placeholder={t("deckRdAppsSearch")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || pending !== null || !results[0]) return;
            event.preventDefault();
            request(results[0].id);
          }}
        />
        {pending ? <p className="deck-rd-apps-status" role="status">{t(pending === "list" ? "deckRdAppsLoading" : "deckRdAppsOpening")}</p> : null}
        {error ? (
          <div className="deck-rd-apps-status" role="alert">
            <p>{t(error === "list" ? "deckRdAppsListFailed" : "deckRdAppsOpenFailed")}</p>
            <Button variant="ghost" size="sm" onClick={() => request()}>{t("deckRdAppsRefresh")}</Button>
          </div>
        ) : null}
        {pending !== "list" && error !== "list" ? (
          results.length === 0 ? <p className="deck-rd-apps-status" role="status">{t("deckRdAppsEmpty")}</p> : (
            <ul className="deck-rd-apps-list">
              {results.map((app) => (
                <li key={app.id}>
                  <button type="button" disabled={pending !== null} onClick={() => request(app.id)}>
                    <span>
                      <strong>{app.name}</strong>
                      {app.alias !== app.name ? <small>{app.alias}</small> : null}
                    </span>
                    {app.running ? <small className="deck-rd-apps-running">{t("deckRdAppsRunning")}</small> : null}
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </div>
    </dialog>
  );
}
