import { useMemo, useState } from "react";

import type { MailAttachmentView, MailDetail } from "@you-brain/core/mail/types.js";

import { Banner } from "../../components/banner.js";
import { Button, IconButton } from "../../components/button.js";
import { Icon } from "../../components/icons.js";
import { Spinner } from "../../components/spinner.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";
import { formatDateTime } from "../../lib/format.js";
import { openLocalPath } from "../../lib/local-path.js";
import { browserWindowBridge } from "../../lib/window.js";
import type { ReplyKind } from "./compose-logic.js";
import { addressLine, addressName, fileSize, mailDocument } from "./logic.js";

/** 一封信。换一封时由外层按 id 重新挂载，「显示图片」只对当前这封有效。 */
export function MailReader({
  detail,
  others,
  onFlag,
  onReply,
  onEditDraft,
}: {
  detail: MailDetail;
  /** 除了发件人还有别的收件人，才需要「回复全部」。 */
  others: boolean;
  onFlag: (patch: { seen?: boolean; flagged?: boolean }) => void;
  onReply: (kind: ReplyKind) => void;
  /** 草稿箱里的邮件才有：接着写，不能回复。 */
  onEditDraft: (() => void) | null;
}) {
  const { t, language, timeZone } = useDaemon();
  const [images, setImages] = useState(false);
  const source = useMemo(() => (detail.html === null ? null : mailDocument(detail.html, images)), [detail.html, images]);

  return (
    <article className="mail-message">
      <header className="mail-message-head">
        <div className="mail-message-title">
          <h2>{detail.subject || t("mailNoSubject")}</h2>
          <span className="mail-message-actions">
            {onEditDraft ? (
              <Button size="sm" icon={<Icon name="pencil" size={14} />} onClick={onEditDraft}>{t("mailEditDraft")}</Button>
            ) : (
              <>
                <IconButton label={t("mailReply")} onClick={() => onReply("reply")}><Icon name="reply" /></IconButton>
                {others ? <IconButton label={t("mailReplyAll")} onClick={() => onReply("replyAll")}><Icon name="reply-all" /></IconButton> : null}
                <IconButton label={t("mailForward")} onClick={() => onReply("forward")}><Icon name="forward" /></IconButton>
              </>
            )}
            <IconButton
              className={detail.flagged ? "mail-star is-on" : "mail-star"}
              label={t(detail.flagged ? "mailUnstar" : "mailStar")}
              aria-pressed={detail.flagged}
              onClick={() => onFlag({ flagged: !detail.flagged })}
            >
              <Icon name="star" />
            </IconButton>
            <IconButton label={t(detail.seen ? "mailMarkUnread" : "mailMarkRead")} onClick={() => onFlag({ seen: !detail.seen })}>
              <Icon name={detail.seen ? "mail" : "mail-open"} />
            </IconButton>
          </span>
        </div>
        <p className="mail-message-from">
          <strong>{addressName(detail.from) || t("mailUnknownSender")}</strong>
          {/* 名字可以随便写，始终把真实地址也显示出来。 */}
          {detail.from?.name ? <span className="mail-address">{detail.from.address}</span> : null}
          <time dateTime={detail.date}>{formatDateTime(detail.date, language, timeZone)}</time>
        </p>
        {detail.to.length > 0 ? <Recipients label={t("mailTo")} value={addressLine(detail.to)} /> : null}
        {detail.cc.length > 0 ? <Recipients label={t("mailCc")} value={addressLine(detail.cc)} /> : null}
        {detail.attachments.length > 0 ? (
          <ul className="mail-attachments" aria-label={t("mailAttachments", { count: detail.attachments.length })}>
            {detail.attachments.map((item) => <Attachment key={item.part} messageId={detail.id} item={item} />)}
          </ul>
        ) : null}
      </header>
      {detail.remoteImages && !images ? (
        <Banner tone="info" action={<Button size="sm" onClick={() => setImages(true)}>{t("mailImagesShow")}</Button>}>
          {t("mailImagesBlocked")}
        </Banner>
      ) : null}
      {detail.truncated ? <Banner tone="info">{t("mailTruncated")}</Banner> : null}
      {source !== null ? (
        // 没有 allow-scripts 和 allow-same-origin：邮件里的内容跑不了脚本，也碰不到本应用。
        <iframe
          key={images ? "images" : "plain"}
          className="mail-body-html"
          title={t("mailBodyTitle")}
          sandbox="allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          srcDoc={source}
        />
      ) : detail.text.trim() !== "" ? (
        <pre className="mail-body-text">{detail.text}</pre>
      ) : (
        <p className="mail-body-none">{t("mailBodyEmpty")}</p>
      )}
    </article>
  );
}

function Recipients({ label, value }: { label: string; value: string }) {
  return (
    <p className="mail-message-to" title={value}>
      <span>{label}</span>
      {value}
    </p>
  );
}

function Attachment({ messageId, item }: { messageId: number; item: MailAttachmentView }) {
  const { client, t } = useDaemon();
  const { push } = useToast();
  const [saving, setSaving] = useState(false);

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      const saved = await client.mailSaveAttachment({ id: messageId, part: item.part });
      const bridge = browserWindowBridge();
      push({
        message: t("mailSaved", { name: saved.filename }),
        tone: "success",
        ...(bridge.invoke
          ? {
              action: {
                label: t("mailOpenFile"),
                onClick: () => {
                  void openLocalPath(bridge, saved.path).catch((caught: unknown) => {
                    push({ message: t("mailOpenFailed", { error: String(caught instanceof Error ? caught.message : caught) }), tone: "danger" });
                  });
                },
              },
            }
          : {}),
      });
    } catch (caught) {
      push({ message: t("mailSaveFailed", { error: caught instanceof Error ? caught.message : "" }), tone: "danger" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <li>
      <button type="button" className="mail-attachment" disabled={saving} title={t("mailSaveAttachment", { name: item.filename })} onClick={() => void save()}>
        <Icon name="paperclip" size={14} />
        <span className="mail-attachment-name">{item.filename}</span>
        <span className="mail-attachment-size">{saving ? t("mailSaving") : fileSize(item.size)}</span>
        {saving ? <Spinner /> : <Icon name="download" size={14} />}
      </button>
    </li>
  );
}
