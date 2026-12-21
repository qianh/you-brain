import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";

import { Button, IconButton } from "../../components/button.js";
import { Icon, type IconName } from "../../components/icons.js";
import { useDaemon } from "../../daemon-context.js";
import type { MessageKey } from "../../i18n/messages.js";
import { cleanFragment, cleanPasted, safeHref } from "./editor-html.js";

export interface EditorHandle {
  /** 没写东西时是空字符串。 */
  html(): string;
  focus(): void;
  /** 等正在读取的图片都放进正文。 */
  settled(): Promise<void>;
}

const MARKS: ReadonlyArray<{ command: string; icon: IconName; label: MessageKey }> = [
  { command: "bold", icon: "bold", label: "mailBold" },
  { command: "italic", icon: "italic", label: "mailItalic" },
  { command: "underline", icon: "underline", label: "mailUnderline" },
  { command: "strikeThrough", icon: "strikethrough", label: "mailStrike" },
  { command: "insertUnorderedList", icon: "list", label: "mailBullets" },
  { command: "insertOrderedList", icon: "list-ordered", label: "mailNumbers" },
];

/** 按下工具栏按钮时不让编辑区丢掉焦点和选区。 */
const keepSelection = (event: React.MouseEvent): void => event.preventDefault();

function dataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取失败"));
    reader.readAsDataURL(file);
  });
}

const isPicture = (file: File): boolean => /^image\/(?:png|jpeg|gif|webp)$/u.test(file.type);

/**
 * 带格式的正文。用浏览器自带的编辑能力（execCommand 虽标为过时，WebKit 和 Chromium 都支持，且自带撤销）。
 * 内容只在打开时写进去一次，之后由浏览器管理，React 不重渲染它，否则会打断输入法。
 */
export function MailEditor({
  ref,
  initial,
  disabled,
  onChange,
  onFiles,
}: {
  ref: Ref<EditorHandle>;
  initial: string;
  disabled: boolean;
  onChange: () => void;
  /** 拖进来或粘贴的、不能放进正文的文件，改当附件。 */
  onFiles: (files: File[]) => void;
}) {
  const { t } = useDaemon();
  const box = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const range = useRef<Range | null>(null);
  const dragging = useRef(false);
  const reading = useRef<Promise<unknown>>(Promise.resolve());
  const [on, setOn] = useState<readonly string[]>([]);
  const [link, setLink] = useState<string | null>(null);

  useLayoutEffect(() => {
    box.current?.replaceChildren(cleanFragment(initial, { colors: true }));
    box.current?.toggleAttribute("data-blank", initial === "");
    // 只在打开时写入，见组件说明。
  }, []);

  useImperativeHandle(ref, () => ({
    html: () => {
      const node = box.current;
      if (!node) return "";
      return (node.textContent ?? "").trim() === "" && !node.querySelector("img, table, hr") ? "" : node.innerHTML;
    },
    focus: () => box.current?.focus(),
    settled: async () => {
      await reading.current;
    },
  }), []);

  useEffect(() => {
    const update = (): void => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0 || !box.current?.contains(selection.anchorNode)) return;
      range.current = selection.getRangeAt(0).cloneRange();
      setOn((old) => {
        const next = MARKS.map((item) => item.command).filter((command) => document.queryCommandState(command));
        return next.join() === old.join() ? old : next;
      });
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, []);

  /** 点过文件选择、链接输入框之后，回到原来的位置再插入。 */
  const restore = (): void => {
    box.current?.focus();
    const selection = document.getSelection();
    if (!selection || !box.current) return;
    if (range.current && box.current.contains(range.current.startContainer)) {
      selection.removeAllRanges();
      selection.addRange(range.current);
    } else if (!box.current.contains(selection.anchorNode)) {
      selection.selectAllChildren(box.current);
      selection.collapseToEnd();
    }
  };

  const run = (command: string, value?: string): void => {
    // execCommand 作用于整个页面：窗口已经关掉时再执行，会改到别的编辑区。
    if (!box.current) return;
    restore();
    document.execCommand("styleWithCSS", false, "false");
    document.execCommand(command, false, value);
    onChange();
  };

  const insertPictures = async (files: readonly File[]): Promise<void> => {
    const urls = await Promise.all(files.map(dataUrl));
    run("insertHTML", urls.map((url) => `<img src="${url}" style="max-width:100%">`).join("") + "<br>");
  };

  const take = (files: File[]): void => {
    const pictures = files.filter(isPicture);
    const rest = files.filter((file) => !isPicture(file));
    if (pictures.length > 0) reading.current = Promise.all([reading.current, insertPictures(pictures).catch(() => onFiles(pictures))]);
    if (rest.length > 0) onFiles(rest);
  };

  const insert = (data: DataTransfer): void => {
    const html = data.getData("text/html");
    const text = data.getData("text/plain");
    const clean = html === "" ? "" : cleanPasted(html);
    if (clean !== "") run("insertHTML", clean);
    else if (text !== "") run("insertText", text);
  };

  const applyLink = (): void => {
    const typed = (link ?? "").trim();
    const href = safeHref(/^[a-z][a-z\d+.-]*:/iu.test(typed) ? typed : typed.includes("@") && !typed.includes("/") ? `mailto:${typed}` : `https://${typed}`);
    if (typed === "" || href === null) return;
    setLink(null);
    if (range.current && !range.current.collapsed) {
      run("createLink", href);
      return;
    }
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.textContent = typed;
    run("insertHTML", anchor.outerHTML);
  };

  return (
    <div className="mail-editor">
      <div className="mail-editor-tools" role="toolbar" aria-label={t("mailFormat")} onMouseDown={(event) => { if (!(event.target instanceof HTMLInputElement)) keepSelection(event); }}>
        {MARKS.map((item) => (
          <IconButton key={item.command} className={on.includes(item.command) ? "sm is-on" : "sm"} label={t(item.label)} aria-pressed={on.includes(item.command)} disabled={disabled} onClick={() => run(item.command)}>
            <Icon name={item.icon} size={15} />
          </IconButton>
        ))}
        <IconButton className={link !== null ? "sm is-on" : "sm"} label={t("mailLink")} aria-expanded={link !== null} disabled={disabled} onClick={() => setLink(link === null ? "" : null)}>
          <Icon name="link" size={15} />
        </IconButton>
        <IconButton className="sm" label={t("mailPicture")} disabled={disabled} onClick={() => picker.current?.click()}>
          <Icon name="image" size={15} />
        </IconButton>
        <IconButton className="sm" label={t("mailPlain")} disabled={disabled} onClick={() => { run("removeFormat"); run("unlink"); }}>
          <Icon name="remove-format" size={15} />
        </IconButton>
        <input
          ref={picker}
          type="file"
          hidden
          multiple
          accept="image/png,image/jpeg,image/gif,image/webp"
          onChange={(event) => {
            take([...(event.currentTarget.files ?? [])]);
            event.currentTarget.value = "";
          }}
        />
      </div>
      {link !== null ? (
        <form className="mail-editor-link" onSubmit={(event) => { event.preventDefault(); applyLink(); }}>
          <input
            autoFocus
            className="field-control"
            aria-label={t("mailLinkUrl")}
            placeholder="https://"
            spellCheck={false}
            value={link}
            onChange={(event) => setLink(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              setLink(null);
              restore();
            }}
          />
          <Button size="sm" type="submit" disabled={link.trim() === ""}>{t("mailLinkInsert")}</Button>
        </form>
      ) : null}
      <div
        ref={box}
        className="mail-editor-body"
        role="textbox"
        aria-multiline="true"
        aria-label={t("mailBodyTitle")}
        data-placeholder={t("mailBodyPlaceholder")}
        contentEditable={!disabled}
        suppressContentEditableWarning
        onInput={(event) => {
          // 删空后浏览器会留下一个 <br>，不能用 :empty 判断。
          const node = event.currentTarget;
          node.toggleAttribute("data-blank", (node.textContent ?? "") === "" && !node.querySelector("img, table, hr, ul, ol, blockquote"));
          onChange();
        }}
        onPaste={(event) => {
          event.preventDefault();
          const files = [...event.clipboardData.files];
          // 从表格软件复制时，剪贴板里既有内容又有截图，要的是内容。
          if (files.length > 0 && event.clipboardData.getData("text/plain") === "") take(files);
          else insert(event.clipboardData);
        }}
        onDragStart={() => { dragging.current = true; }}
        onDragEnd={() => { dragging.current = false; }}
        onDrop={(event) => {
          // 在编辑区内部拖动文字，交给浏览器。
          if (dragging.current) return;
          event.preventDefault();
          event.stopPropagation();
          const files = [...event.dataTransfer.files];
          if (files.length > 0) take(files);
          else insert(event.dataTransfer);
        }}
      />
    </div>
  );
}
