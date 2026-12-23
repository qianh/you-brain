import { useState } from "react";

import { defaultSmtpHost, detectMailProvider, MAIL_PROVIDERS, mailHost, mailProvider, SMTP_PORT } from "@you-brain/core/mail/providers.js";
import type { MailAccountView, MailProviderId } from "@you-brain/core/mail/types.js";

import { Banner } from "../../components/banner.js";
import { Button } from "../../components/button.js";
import { ConfirmDialog, Dialog } from "../../components/dialog.js";
import { Input } from "../../components/input.js";
import { Select } from "../../components/select.js";
import { useDaemon } from "../../daemon-context.js";
import type { MessageKey } from "../../i18n/messages.js";

/** 添加邮箱（`account` 为空）或改已有邮箱的设置。每次打开都重新挂载，表单从头开始。 */
export function MailAccountDialog({
  account,
  onClose,
  onSaved,
  onRemoved,
}: {
  account: MailAccountView | null;
  onClose: () => void;
  onSaved: (account: MailAccountView) => void;
  onRemoved: (accountId: string) => void;
}) {
  const { client, t } = useDaemon();
  const [email, setEmail] = useState(account?.email ?? "");
  const [picked, setPicked] = useState<MailProviderId | null>(account?.provider ?? null);
  const [password, setPassword] = useState("");
  const [label, setLabel] = useState(account && account.label !== account.email ? account.label : "");
  const [host, setHost] = useState(account?.host ?? "");
  const [port, setPort] = useState(account ? String(account.port) : "");
  const [user, setUser] = useState(account && account.user !== account.email ? account.user : "");
  const [senderName, setSenderName] = useState(account?.senderName ?? "");
  const [smtpHost, setSmtpHost] = useState(account && account.smtpHost !== defaultSmtpHost(account.host) ? account.smtpHost : "");
  const [smtpPort, setSmtpPort] = useState(account && account.smtpPort !== SMTP_PORT ? String(account.smtpPort) : "");
  const [server, setServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  // 常见邮箱按域名自动认出；企业邮箱用自己的域名，要用户选。
  const provider = picked ?? detectMailProvider(email);
  const showServer = server || provider === "custom";
  const portNumber = parsePort(port);
  const smtpPortNumber = parsePort(smtpPort);
  const imapHost = host.trim() || (provider && mailHost(provider, email)) || "";
  const ready =
    email.includes("@") &&
    provider !== null &&
    (account !== null || password.trim() !== "") &&
    (provider !== "custom" || host.trim() !== "") &&
    portNumber !== null &&
    smtpPortNumber !== null;

  const submit = async (): Promise<void> => {
    if (!ready || busy || provider === null) return;
    setBusy(true);
    setError(null);
    try {
      const common = {
        ...(host.trim() !== "" ? { host: host.trim() } : {}),
        ...(portNumber ? { port: portNumber } : {}),
        senderName: senderName.trim(),
      };
      const saved = account
        ? await client.mailUpdateAccount({
            id: account.id,
            label: label.trim() || account.email,
            user: user.trim() || account.email,
            ...(password.trim() !== "" ? { password } : {}),
            // 留空就是用默认值，之前手动填过的也要清掉。
            smtpHost: smtpHost.trim(),
            smtpPort: smtpPortNumber ?? null,
            ...common,
          })
        : await client.mailAddAccount({
            email: email.trim(),
            password,
            provider,
            ...(label.trim() !== "" ? { label: label.trim() } : {}),
            ...(user.trim() !== "" ? { user: user.trim() } : {}),
            ...(smtpHost.trim() !== "" ? { smtpHost: smtpHost.trim() } : {}),
            ...(smtpPortNumber ? { smtpPort: smtpPortNumber } : {}),
            ...common,
          });
      onSaved(saved);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("loadFailed"));
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!account) return;
    setBusy(true);
    try {
      await client.mailRemoveAccount(account.id);
      onRemoved(account.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("loadFailed"));
      setRemoving(false);
      setBusy(false);
    }
  };

  if (removing && account) {
    return (
      <ConfirmDialog
        open
        onClose={() => setRemoving(false)}
        onConfirm={() => void remove()}
        title={t("mailRemoveTitle", { name: account.label })}
        description={t("mailRemoveBody")}
        confirmLabel={t("mailRemove")}
        cancelLabel={t("mailCancel")}
        tone="danger"
        loading={busy}
      />
    );
  }

  return (
    <Dialog
      open
      onClose={() => { if (!busy) onClose(); }}
      title={account ? t("mailEditTitle") : t("mailAdd")}
      {...(account ? { description: account.email } : {})}
      className="mail-dialog"
      footer={
        <>
          {account ? (
            <Button variant="ghost" className="mail-dialog-remove" disabled={busy} onClick={() => setRemoving(true)}>
              {t("mailRemove")}
            </Button>
          ) : null}
          <Button variant="ghost" data-cancel="" disabled={busy} onClick={onClose}>{t("mailCancel")}</Button>
          <Button variant="primary" loading={busy} disabled={!ready} onClick={() => void submit()}>
            {busy ? t("mailConnecting") : account ? t("mailSave") : t("mailAdd")}
          </Button>
        </>
      }
    >
      <form
        className="mail-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {account ? null : (
          <>
            <Field label={t("mailFieldEmail")}>
              <Input
                label={t("mailFieldEmail")}
                type="email"
                autoComplete="off"
                spellCheck={false}
                placeholder="name@example.com"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </Field>
            <Field label={t("mailFieldProvider")}>
              <Select
                label={t("mailFieldProvider")}
                value={provider ?? ""}
                placeholder={t("mailProviderPick")}
                options={MAIL_PROVIDERS.map((item) => ({ value: item.id, label: t(`mailProvider_${item.id}` as MessageKey) }))}
                onChange={(value) => setPicked(value as MailProviderId)}
              />
            </Field>
          </>
        )}
        <Field
          label={t(account ? "mailFieldPasswordKeep" : "mailFieldPassword")}
          hint={provider ? linkedHint(t(`mailHint_${provider}` as MessageKey), mailProvider(provider).passwordUrl) : t("mailPasswordStored")}
        >
          <Input
            label={t("mailFieldPassword")}
            secret
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        <Field label={t("mailFieldLabel")}>
          <Input label={t("mailFieldLabel")} placeholder={email} maxLength={60} value={label} onChange={(event) => setLabel(event.target.value)} />
        </Field>
        <Field label={t("mailFieldSender")}>
          <Input label={t("mailFieldSender")} placeholder={t("mailFieldSenderPlaceholder")} maxLength={60} value={senderName} onChange={(event) => setSenderName(event.target.value)} />
        </Field>
        {showServer ? (
          <>
            <div className="mail-form-server">
              <Field label={t("mailFieldHost")}>
                <Input
                  label={t("mailFieldHost")}
                  spellCheck={false}
                  placeholder={(provider && mailHost(provider, email)) || "imap.example.com"}
                  value={host}
                  onChange={(event) => setHost(event.target.value)}
                />
              </Field>
              <Field label={t("mailFieldPort")}>
                <Input
                  label={t("mailFieldPort")}
                  inputMode="numeric"
                  placeholder={String(mailProvider(provider ?? "custom").port)}
                  value={port}
                  onChange={(event) => setPort(event.target.value)}
                />
              </Field>
            </div>
            <div className="mail-form-server">
              <Field label={t("mailFieldSmtpHost")}>
                <Input
                  label={t("mailFieldSmtpHost")}
                  spellCheck={false}
                  placeholder={imapHost ? defaultSmtpHost(imapHost) : "smtp.example.com"}
                  value={smtpHost}
                  onChange={(event) => setSmtpHost(event.target.value)}
                />
              </Field>
              <Field label={t("mailFieldPort")}>
                <Input label={t("mailFieldPort")} inputMode="numeric" placeholder={String(SMTP_PORT)} value={smtpPort} onChange={(event) => setSmtpPort(event.target.value)} />
              </Field>
            </div>
            <Field label={t("mailFieldUser")}>
              <Input
                label={t("mailFieldUser")}
                autoComplete="off"
                spellCheck={false}
                placeholder={t("mailFieldUserPlaceholder")}
                value={user}
                onChange={(event) => setUser(event.target.value)}
              />
            </Field>
          </>
        ) : (
          <Button variant="ghost" size="sm" className="mail-form-more" onClick={() => setServer(true)}>{t("mailShowServer")}</Button>
        )}
        {provider ? <p className="mail-form-note">{t("mailPasswordStored")}</p> : null}
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {/* 回车提交要有一个提交按钮；看得见的按钮在弹框底栏里。 */}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/** 没填是 `undefined`（用默认值），填错是 `null`。 */
function parsePort(text: string): number | null | undefined {
  if (text.trim() === "") return undefined;
  const port = Number(text);
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

/** 把提示里的授权码页面地址换成可点的链接；桌面壳会用系统浏览器打开。 */
export function linkedHint(text: string, url: string | undefined): React.ReactNode {
  const shown = url?.replace(/^https?:\/\//, "");
  const at = shown ? text.indexOf(shown) : -1;
  if (!url || !shown || at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <a className="mail-field-link" href={url} target="_blank" rel="noreferrer noopener">{shown}</a>
      {text.slice(at + shown.length)}
    </>
  );
}

function Field({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="mail-field">
      <span className="mail-field-label">{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </div>
  );
}
