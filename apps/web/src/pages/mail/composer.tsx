import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { MAIL_SEND_MAX_BYTES, type MailAccountView } from "@you-brain/core/mail/types.js";

import { BrowserDaemonError } from "../../api/client.js";
import { Banner } from "../../components/banner.js";
import { Button, IconButton } from "../../components/button.js";
import { ConfirmDialog, Dialog } from "../../components/dialog.js";
import { Icon } from "../../components/icons.js";
import { Select } from "../../components/select.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";
import { composeForm, packUnsent, validAddress, type Compose, type ComposeFile, type Unfinished } from "./compose-logic.js";
import { MailEditor, type EditorHandle } from "./editor.js";
import { fileSize } from "./logic.js";
import { Recipients } from "./recipients.js";
import { claimUnsent, dropUnsent, parkUnsent, saveUnsent } from "./unsent.js";

const BACKUP_DELAY_MS = 800;

/** 写信窗口：浮在右下角，写的时候可以照常翻看别的邮件。每封信重新挂载一次。 */
export function MailComposer({
  initial,
  resumed,
  note,
  accounts,
  minimized,
  onMinimize,
  onDirty,
  onClose,
}: {
  initial: Compose;
  /** 接着写上次没写完的那封时才有。 */
  resumed: Unfinished | null;
  /** 打开时要告诉用户的事，例如少了附件。 */
  note: string | null;
  accounts: readonly MailAccountView[];
  minimized: boolean;
  onMinimize: (minimized: boolean) => void;
  onDirty: () => void;
  /** `stored`：已经发出或存成草稿，不是丢弃。 */
  onClose: (stored: boolean) => void;
}) {
  const { client, t } = useDaemon();
  const { push } = useToast();
  const [compose, setCompose] = useState(initial);
  const [copies, setCopies] = useState(initial.cc.length > 0 || initial.bcc.length > 0);
  const [busy, setBusy] = useState<"sending" | "saving" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<"close" | "subject" | null>(null);
  const [dropping, setDropping] = useState(false);
  const editor = useRef<EditorHandle>(null);
  const picker = useRef<HTMLInputElement>(null);
  const latest = useRef(compose);
  latest.current = compose;
  const dirty = useRef(resumed !== null);
  const [id] = useState(() => resumed?.id ?? crypto.randomUUID());
  const sendId = useRef(resumed?.sendId ?? crypto.randomUUID());
  /** 这个编号发过一次；之后改了内容就要换编号。 */
  const tried = useRef(resumed?.sending ?? false);
  /** 上一次发送没有明确结果。 */
  const unsure = useRef(resumed?.sending ?? false);
  /** 正在发送或保存；状态要等重渲染才变，连按两次时靠它拦。 */
  const working = useRef(false);
  const finished = useRef(false);
  /** 窗口已随页面卸载；发送结果之后才到时，不能再去动页面。 */
  const gone = useRef(false);
  const [unsaved, setUnsaved] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const current = useCallback(
    (): Omit<Unfinished, "lost"> => ({ compose: { ...latest.current, html: editor.current?.html() ?? "" }, id, sendId: sendId.current, sending: unsure.current }),
    [id],
  );

  const backup = useCallback(async (): Promise<void> => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
    const data = packUnsent(current());
    const stored = data !== null && (await saveUnsent(client, id, data).then(() => true, () => false));
    setUnsaved(!stored);
  }, [client, current, id]);

  const touched = useCallback((): void => {
    dirty.current = true;
    onDirty();
    setError(null);
    // 改过内容就是另一封信；沿用旧编号，对方的邮箱可能会把它当成重复的丢掉。
    if (tried.current) {
      tried.current = false;
      sendId.current = crypto.randomUUID();
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void backup(), BACKUP_DELAY_MS);
  }, [backup, onDirty]);

  // 用 layout effect：卸载时要赶在编辑区消失之前取走内容。
  useLayoutEffect(() => {
    gone.current = false;
    if (resumed) claimUnsent(id);
    // 回复时收件人已经填好，直接写正文。
    if (initial.to.length > 0) editor.current?.focus();
    const flush = (): void => {
      if (timer.current !== undefined) void backup();
    };
    window.addEventListener("pagehide", flush);
    return () => {
      gone.current = true;
      window.removeEventListener("pagehide", flush);
      if (dirty.current && !finished.current) parkUnsent({ ...current(), lost: 0 });
      flush();
    };
    // 只在打开和关闭时。
  }, []);

  const change = (patch: Partial<Compose>): void => {
    setCompose((old) => ({ ...old, ...patch }));
    touched();
  };

  const addFiles = (files: readonly File[]): void => {
    if (files.length === 0) return;
    const added: ComposeFile[] = files.map((file) => ({ key: crypto.randomUUID(), name: file.name, size: file.size, file }));
    setCompose((old) => ({ ...old, files: [...old.files, ...added] }));
    touched();
  };

  const finish = (stored: boolean): void => {
    finished.current = true;
    window.clearTimeout(timer.current);
    timer.current = undefined;
    dropUnsent(client, id);
    if (!gone.current) onClose(stored);
  };

  /** 发送和保存前的共同准备：等图片读完，再锁住窗口。 */
  const begin = async (kind: "sending" | "saving"): Promise<string> => {
    working.current = true;
    setAsking(null);
    setError(null);
    onDirty();
    await editor.current?.settled();
    const html = editor.current?.html() ?? "";
    setBusy(kind);
    return html;
  };
  const end = (message: string): void => {
    working.current = false;
    setBusy(null);
    setError(message);
  };

  const send = async (confirmed = false): Promise<void> => {
    if (working.current) return;
    const { to, cc, bcc, subject } = latest.current;
    const everyone = [...to, ...cc, ...bcc];
    const wrong = everyone.find((item) => !validAddress(item.address));
    if (everyone.length === 0) return setError(t("mailNeedRecipient"));
    if (wrong) return setError(t("mailBadRecipient", { address: wrong.address }));
    if (subject.trim() === "" && !confirmed) return setAsking("subject");
    const html = await begin("sending");
    if (latest.current.files.reduce((sum, item) => sum + item.size, (html.length * 3) / 4) > MAIL_SEND_MAX_BYTES) {
      return end(t("mailTooLarge", { size: fileSize(MAIL_SEND_MAX_BYTES) }));
    }
    // 先记下「正在发」：万一途中重启，找回时才能提醒可能已经发出。
    const before = unsure.current;
    unsure.current = true;
    tried.current = true;
    await backup();
    try {
      const { rejected } = await client.mailSend(composeForm(latest.current, html, sendId.current));
      push(rejected.length > 0 ? { message: t("mailSentPartly", { addresses: rejected.join("、") }), tone: "danger" } : { message: t("mailSent"), tone: "success" });
      finish(true);
    } catch (caught) {
      // 只有 daemon 明确说没发出，才算没发出。
      if (caught instanceof BrowserDaemonError && caught.code !== "MAIL_UNSURE" && caught.status >= 400) unsure.current = before;
      void backup();
      end(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const save = async (): Promise<void> => {
    if (working.current) return;
    const html = await begin("saving");
    try {
      await client.mailSaveDraft(composeForm(latest.current, html, sendId.current));
      push({ message: t("mailDraftSaved"), tone: "success" });
      finish(true);
    } catch (caught) {
      end(t("mailDraftFailed", { error: caught instanceof Error ? caught.message : String(caught) }));
    }
  };

  const close = (): void => {
    if (working.current) return;
    if (dirty.current) setAsking("close");
    else finish(false);
  };

  const title = compose.subject.trim() || t(compose.source ? (compose.source.kind === "reply" ? "mailReply" : "mailForward") : "mailWrite");

  return (
    <section
      className={["mail-composer", minimized ? "is-minimized" : "", dropping ? "is-dropping" : ""].filter(Boolean).join(" ")}
      aria-label={t("mailWrite")}
      onKeyDown={(event) => {
        // 弹框里的按键也会冒泡到这里，那时不能触发发送。
        if (asking === null && event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
          event.preventDefault();
          // 先让正在输入的收件人变成标签，再发。
          if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
          window.setTimeout(() => void send(), 0);
        }
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); }}
      onDropCapture={() => setDropping(false)}
      onDrop={(event) => {
        event.preventDefault();
        if (!busy) addFiles([...event.dataTransfer.files]);
      }}
    >
      <header className="mail-composer-head">
        <button type="button" className="mail-composer-title" aria-expanded={!minimized} onClick={() => onMinimize(!minimized)}>{title}</button>
        <IconButton className="sm" label={t(minimized ? "mailRestore" : "mailMinimize")} onClick={() => onMinimize(!minimized)}>
          <Icon name={minimized ? "chevron-up" : "minus"} size={15} />
        </IconButton>
        <IconButton className="sm" label={t("mailClose")} disabled={busy !== null} onClick={close}>
          <Icon name="x" size={15} />
        </IconButton>
      </header>
      <div className="mail-composer-main" inert={busy !== null} hidden={minimized}>
        {accounts.length > 1 ? (
          <div className="mail-recipients">
            <span className="mail-recipients-label">{t("mailFrom")}</span>
            <Select
              label={t("mailFrom")}
              value={compose.accountId}
              options={accounts.map((item) => ({ value: item.id, label: item.label === item.email ? item.email : `${item.label}（${item.email}）` }))}
              onChange={(value) => change({ accountId: value })}
            />
          </div>
        ) : null}
        <Recipients label={t("mailTo")} value={compose.to} autoFocus={initial.to.length === 0} onChange={(to) => change({ to })}>
          {copies ? null : <Button variant="ghost" size="sm" onClick={() => setCopies(true)}>{t("mailAddCopies")}</Button>}
        </Recipients>
        {copies ? (
          <>
            <Recipients label={t("mailCc")} value={compose.cc} onChange={(cc) => change({ cc })} />
            <Recipients label={t("mailBcc")} value={compose.bcc} onChange={(bcc) => change({ bcc })} />
          </>
        ) : null}
        <label className="mail-recipients">
          <span className="mail-recipients-label">{t("mailSubject")}</span>
          <input value={compose.subject} maxLength={900} onChange={(event) => change({ subject: event.target.value })} />
        </label>
        <MailEditor ref={editor} initial={initial.html} disabled={busy !== null} onChange={touched} onFiles={addFiles} />
        {compose.files.length > 0 ? (
          <ul className="mail-attachments" aria-label={t("mailAttachments", { count: compose.files.length })}>
            {compose.files.map((item) => (
              <li key={item.key} className="mail-attachment">
                <Icon name="paperclip" size={14} />
                <span className="mail-attachment-name" title={item.name}>{item.name}</span>
                <span className="mail-attachment-size">{fileSize(item.size)}</span>
                <IconButton className="sm" label={t("mailRecipientRemove", { name: item.name })} onClick={() => change({ files: compose.files.filter((other) => other !== item) })}>
                  <Icon name="x" size={13} />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : null}
        {compose.source ? (
          <label className="mail-composer-quote">
            <input type="checkbox" checked={compose.quote} onChange={(event) => change({ quote: event.target.checked })} />
            {t("mailQuote")}
          </label>
        ) : null}
      </div>
      {minimized ? null : (
        <>
          {note && error === null ? <Banner tone={resumed?.sending ? "warn" : "info"}>{note}</Banner> : null}
          {unsaved && error === null ? <Banner tone="warn">{t("mailNotBackedUp")}</Banner> : null}
          {error ? <Banner tone="danger">{error}</Banner> : null}
          <footer className="mail-composer-foot">
            <Button variant="primary" loading={busy === "sending"} disabled={busy !== null} onClick={() => void send()}>
              {t(busy === "sending" ? "mailSending" : "mailSend")}
            </Button>
            <Button variant="ghost" icon={<Icon name="paperclip" size={14} />} disabled={busy !== null} onClick={() => picker.current?.click()}>{t("mailAttach")}</Button>
            <Button variant="ghost" loading={busy === "saving"} disabled={busy !== null} onClick={() => void save()}>{t("mailSaveDraft")}</Button>
            <input
              ref={picker}
              type="file"
              hidden
              multiple
              onChange={(event) => {
                addFiles([...(event.currentTarget.files ?? [])]);
                event.currentTarget.value = "";
              }}
            />
          </footer>
        </>
      )}
      <ConfirmDialog
        open={asking === "subject"}
        onClose={() => setAsking(null)}
        onConfirm={() => void send(true)}
        title={t("mailNoSubjectTitle")}
        description={t("mailNoSubjectBody")}
        confirmLabel={t("mailSendAnyway")}
        cancelLabel={t("mailKeepWriting")}
      />
      <Dialog
        open={asking === "close"}
        onClose={() => setAsking(null)}
        title={t("mailCloseTitle")}
        description={t("mailCloseBody")}
        footer={
          <>
            <Button variant="ghost" className="mail-dialog-remove" onClick={() => finish(false)}>{t("mailDiscard")}</Button>
            <Button variant="ghost" data-cancel="" onClick={() => setAsking(null)}>{t("mailKeepWriting")}</Button>
            <Button variant="primary" onClick={() => void save()}>{t("mailSaveDraft")}</Button>
          </>
        }
      />
    </section>
  );
}
