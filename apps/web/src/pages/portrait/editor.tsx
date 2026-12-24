import { useEffect, useState } from "react";
import type { PortraitResponse } from "@you-brain/core/http/types.js";

import { BrowserDaemonError } from "../../api/client.js";
import { Button } from "../../components/button.js";
import { useToast } from "../../components/toast.js";
import { useDaemon } from "../../daemon-context.js";

/** 与 core 的 TWIN_BUDGET 一致：常驻层超过上限，保存会被拒。 */
const BUDGET: Record<string, number> = { full: 12_288, coding: 3_072 };

const encoder = new TextEncoder();

/**
 * 整层 Markdown 的编辑器。保存时把载入时的全文作为 base 一起发出，daemon 据此发现期间
 * 夜间沉淀或其他设备的改动，冲突时提示重新加载，不覆盖别处的更新。
 */
export function PortraitEditor({
  variant,
  source,
  onSaved,
  onCancel,
  onReload,
  onDirtyChange,
}: {
  variant: string;
  source: string;
  onSaved: (portrait: PortraitResponse) => void;
  onCancel: () => void;
  onReload: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t, client } = useDaemon();
  const { push } = useToast();
  const [draft, setDraft] = useState(source);
  const [saving, setSaving] = useState(false);
  const dirty = draft !== source;
  const bytes = encoder.encode(draft).length;
  const limit = BUDGET[variant];
  // 与 daemon 一致：达到上限算超，但比载入时短的保存总能存下，方便旧版分身逐步精简。
  const overLimit = limit !== undefined && bytes >= limit && bytes > encoder.encode(source).length;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  async function save(): Promise<void> {
    if (saving || overLimit) return;
    if (!dirty) {
      push({ message: t("portraitEditUnchanged"), tone: "info" });
      onCancel();
      return;
    }
    setSaving(true);
    try {
      const result = await client.savePortrait({ variant, content: draft, base: source });
      push(
        result.version === null
          ? { message: t("portraitEditUnchanged"), tone: "info" }
          : { message: t("portraitEditSaved", { version: result.version }), tone: "success" },
      );
      onSaved(result.portrait);
    } catch (caught: unknown) {
      const conflict = caught instanceof BrowserDaemonError && caught.status === 409;
      const message =
        caught instanceof BrowserDaemonError && caught.message !== "" ? caught.message : t("actionFailed");
      push({
        message,
        tone: "danger",
        ...(conflict ? { action: { label: t("portraitEditReload"), onClick: onReload } } : {}),
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="portrait-editor">
      <p className="portrait-note">{t("portraitEditHint")}</p>
      <textarea
        className="field-control portrait-editor-text"
        autoFocus
        aria-invalid={overLimit}
        aria-describedby="portrait-size"
        value={draft}
        disabled={saving}
        spellCheck={false}
        aria-label={t("portraitEdit")}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          } else if ((event.metaKey || event.ctrlKey) && event.key === "s") {
            event.preventDefault();
            void save();
          }
        }}
      />
      <div className="portrait-editor-bar">
        <span id="portrait-size" className={overLimit ? "portrait-editor-size is-over" : "portrait-editor-size"}>
          {limit === undefined
            ? t("portraitEditBytes", { count: bytes })
            : t("portraitEditBytesLimit", { count: bytes, limit })}
        </span>
        <div className="portrait-correction-actions">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
            {t("portraitEditCancel")}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={saving}
            disabled={saving || overLimit || !dirty}
            onClick={() => {
              void save();
            }}
          >
            {t("portraitEditSave")}
          </Button>
        </div>
      </div>
    </div>
  );
}
