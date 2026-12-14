import { useContext, useEffect, useRef, useState, type ReactNode } from "react";

import type { NotionBlockModel, NotionSegment } from "@you-brain/core/http/types.js";

import { Icon } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";
import { renderMath } from "../../lib/math.js";
import { AssetContext, rememberPreview, useAssetUrl, ZoomableImage } from "./assets.js";
import { searchEmoji } from "./inline-format.js";
import { collectHeadings, isLocalPending, plainSegments, segmentsOf, segmentsText } from "./logic.js";
import { MenuPanel } from "./menu-panel.js";
import { jumpToBlock } from "./outline.js";
import { PageBlocksContext, PageGlyph, PageIndexContext } from "./page-tree.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** 媒体/嵌入类块编辑需要的回调(BlockEditorCallbacks 的子集)。 */
export interface MediaEditor {
  /** 改块属性(链接、说明、公式……);占位块第一次确定内容时写进 Notion。 */
  patchBlock(block: NotionBlockModel, next: NotionBlockModel): void;
  /** 放弃还没写进 Notion 的占位块。 */
  discardPending(blockId: string): void;
  uploadFile(file: File): Promise<string>;
  mentionPages(query: string): Array<{ id: string; title: string; object: "page" | "database" }>;
  pagePath(): Array<{ id: string; title: string; icon: string | null }>;
  pageTitle(id: string): { title: string; icon: string | null } | null;
  openPage(id: string): void;
}

/** 还在上传的占位块:uploadId 以它开头,只在本机显示。 */
export const UPLOADING_PREFIX = "uploading:";

type MediaKind = "image" | "video" | "audio" | "file" | "pdf";
type MediaBlock = Extract<NotionBlockModel, { kind: MediaKind }>;

const ACCEPT: Record<MediaKind, string> = {
  image: "image/*",
  video: "video/*",
  audio: "audio/*",
  file: "*/*",
  pdf: "application/pdf",
};

/** 外链视频:YouTube/Bilibili 转成可嵌入的播放器地址,其余按直链播放。 */
export function videoEmbedUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./u, "");
    if (host === "youtu.be") return `https://www.youtube.com/embed/${parsed.pathname.slice(1)}`;
    if (host.endsWith("youtube.com")) {
      const id = parsed.searchParams.get("v") ?? (parsed.pathname.startsWith("/embed/") ? parsed.pathname.slice(7) : null);
      return id ? `https://www.youtube.com/embed/${id}` : null;
    }
    if (host.endsWith("bilibili.com")) {
      const match = /\/video\/(BV\w+)/u.exec(parsed.pathname);
      return match ? `https://player.bilibili.com/player.html?bvid=${match[1]}&autoplay=0` : null;
    }
    if (host === "vimeo.com") return `https://player.vimeo.com/video/${parsed.pathname.slice(1)}`;
  } catch {
    return null;
  }
  return null;
}

/** 补协议;明显不是链接的返回 null。 */
export function normalizeUrl(raw: string): string | null {
  const value = raw.trim();
  if (value === "") return null;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) return value;
  if (/^[\w-]+(\.[\w-]+)+/u.test(value)) return `https://${value}`;
  return null;
}

/** 选择来源的面板:上传文件 / 嵌入链接(Notion 同款两个标签页)。 */
function SourcePanel({
  label,
  accept,
  t,
  allowUpload,
  initialUrl,
  onUrl,
  onFile,
  onCancel,
}: {
  label: string;
  /** 文件选择框接受的类型。 */
  accept?: string | undefined;
  t: Translate;
  allowUpload: boolean;
  initialUrl: string;
  onUrl: (url: string) => void;
  onFile?: ((file: File) => void) | undefined;
  onCancel: () => void;
}): ReactNode {
  const [tab, setTab] = useState<"upload" | "link">(allowUpload ? "upload" : "link");
  const [url, setUrl] = useState(initialUrl);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tab === "link") input.current?.focus();
  }, [tab]);
  const submit = (): void => {
    const value = normalizeUrl(url);
    if (!value) {
      setError(t("knowledgeMediaBadLink"));
      return;
    }
    onUrl(value);
  };
  return (
    <div className="nb-source" onMouseDown={(event) => event.stopPropagation()}>
      <div className="nb-source-tabs">
        {allowUpload ? (
          <button type="button" className={tab === "upload" ? "is-on" : ""} onClick={() => setTab("upload")}>
            {t("knowledgeMediaUpload")}
          </button>
        ) : null}
        <button type="button" className={tab === "link" ? "is-on" : ""} onClick={() => setTab("link")}>
          {t("knowledgeMediaEmbedLink")}
        </button>
        <span className="nb-source-kind">{label}</span>
        <button type="button" className="nb-source-close" aria-label={t("knowledgeCancel")} onClick={onCancel}>
          <Icon name="x" size={14} />
        </button>
      </div>
      {tab === "upload" && onFile ? (
        <label
          className="nb-source-upload"
          data-over={over ? "true" : "false"}
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setOver(false);
            const file = event.dataTransfer.files[0];
            if (file) onFile(file);
          }}
        >
          <input
            type="file"
            accept={accept ?? "*/*"}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) onFile(file);
            }}
          />
          <Icon name="paperclip" size={18} />
          <span>{t("knowledgeMediaDropFile")}</span>
          <small>{t("knowledgeMediaUploadLimit")}</small>
        </label>
      ) : (
        <form
          className="nb-source-link"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <input
            ref={input}
            value={url}
            placeholder={t("knowledgeLinkPlaceholder")}
            onChange={(event) => {
              setUrl(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") onCancel();
              // 回车自己处理:WebView 里表单的隐式提交不可靠;输入法选词的回车不算。
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <button type="submit" className="nb-btn primary">
            {t("knowledgeMediaEmbed")}
          </button>
          {error ? <div className="nb-source-error">{error}</div> : null}
        </form>
      )}
    </div>
  );
}

/** 文件名的扩展名(大写,最多 4 个字符),文件卡的色块用。 */
export function fileExtension(name: string): string {
  const match = /\.([a-z0-9]{1,5})$/iu.exec(name.trim());
  return match ? match[1]!.toUpperCase().slice(0, 4) : "";
}

const FILE_TONES: ReadonlyArray<[RegExp, string]> = [
  [/^(PDF|PPT|KEY)/u, "red"],
  [/^(DOC|RTF|PAGE|TXT|MD)/u, "blue"],
  [/^(XLS|CSV|TSV|NUMB)/u, "green"],
  [/^(ZIP|RAR|7Z|TAR|GZ|DMG|PKG|APK)/u, "yellow"],
  [/^(JS|TS|PY|JSON|HTML|CSS|SH|RS|GO|SQL|YAML|YML|XML)/u, "purple"],
  [/^(MP3|WAV|M4A|FLAC|MP4|MOV|WEBM)/u, "pink"],
];

/** 文件卡:左边按类型着色的扩展名,右边文件名,点开在新窗口打开。 */
export function FileCard({ name, url, busy, t }: { name: string; url: string | null; busy: boolean; t: Translate }): ReactNode {
  const extension = fileExtension(name);
  const tone = FILE_TONES.find(([pattern]) => pattern.test(extension))?.[1] ?? "gray";
  const body = (
    <>
      <span className={`nb-file-badge nb-bg-${tone} nb-color-${tone}`}>{extension === "" ? <Icon name="paperclip" size={16} /> : extension}</span>
      <span className="nb-file-name">{name || t("knowledgeTypeFile")}</span>
      <Icon name="external-link" size={14} />
    </>
  );
  return url === null ? (
    <span className="nb-file" aria-busy={busy}>
      {body}
    </span>
  ) : (
    <a className="nb-file" href={url} target="_blank" rel="noreferrer">
      {body}
    </a>
  );
}

/** 媒体内容本身(编辑和只读共用):托管文件的链接过期会自动换新。 */
export function MediaContent({ block, t }: { block: MediaBlock; t: Translate }): ReactNode {
  const hosted = block.source !== "external";
  const { url, failed, onError } = useAssetUrl({ blockId: block.id }, block.url, hosted, block.uploadId);
  if (block.kind === "file") return <FileCard name={block.name} url={url} busy={url === null && !failed} t={t} />;
  if (failed) {
    return (
      <div className="nb-media-failed">
        <Icon name={block.kind === "audio" ? "music" : block.kind === "video" ? "video" : "image"} size={18} />
        <span>{t("knowledgeMediaFailed")}</span>
        {block.url !== "" ? (
          <a href={block.url} target="_blank" rel="noreferrer">
            {t("knowledgeMediaOpen")}
          </a>
        ) : null}
      </div>
    );
  }
  if (url === null) return <div className={`nb-media-loading is-${block.kind}`} role="status" aria-label={t("knowledgeLoading")} />;
  switch (block.kind) {
    case "image":
      return <ZoomableImage src={url} alt={segmentsText(block.caption)} onError={onError} />;
    case "video": {
      const embed = videoEmbedUrl(url);
      return embed ? (
        <iframe className="nb-video-embed" src={embed} title={t("knowledgeTypeVideo")} loading="lazy" allow="fullscreen; picture-in-picture" />
      ) : (
        <video className="nb-video" src={url} controls preload="metadata" onError={onError} />
      );
    }
    case "audio":
      return <audio className="nb-audio" src={url} controls preload="metadata" onError={onError} />;
    default:
      return (
        <div className="nb-pdf">
          <iframe src={url} title={block.name} loading="lazy" />
          <FileCard name={block.name} url={url} busy={false} t={t} />
        </div>
      );
  }
}

/** 图片、视频、音频、文件、PDF:展示 + 替换 + 改说明;占位块先选来源。 */
export function MediaView({ block, t, editor }: { block: MediaBlock; t: Translate; editor: MediaEditor }): ReactNode {
  const { fresh } = useContext(AssetContext);
  const pending = isLocalPending(block);
  const [replacing, setReplacing] = useState(false);
  const [captioning, setCaptioning] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const caption = block.caption ?? [];
  const [captionDraft, setCaptionDraft] = useState(segmentsText(caption));
  useEffect(() => setCaptionDraft(segmentsText(block.caption ?? [])), [block.caption]);
  const label = t(`knowledgeType${block.kind[0]!.toUpperCase()}${block.kind.slice(1)}` as MessageKey);

  const setSource = (next: { url: string } | { uploadId: string; name: string }): void => {
    setReplacing(false);
    const base = { ...block, url: "url" in next ? next.url : "", uploadId: "uploadId" in next ? next.uploadId : undefined } as MediaBlock;
    const named = (base.kind === "file" || base.kind === "pdf") && "name" in next ? { ...base, name: next.name } : base;
    editor.patchBlock(block, { ...named, source: "uploadId" in next ? "file" : "external" } as NotionBlockModel);
  };
  const upload = (file: File): void => {
    setUploading(file.name);
    setError(null);
    editor
      .uploadFile(file)
      .then((uploadId) => {
        setUploading(null);
        rememberPreview(uploadId, file);
        setSource({ uploadId, name: file.name });
      })
      .catch((cause: unknown) => {
        setUploading(null);
        setError(cause instanceof Error ? cause.message : String(cause));
      });
  };

  if (pending || replacing) {
    return (
      <div className="nb-media-pending">
        {uploading ? (
          <div className="nb-source-status" role="status">
            <span className="nb-spinner" aria-hidden="true" />
            {t("knowledgeMediaUploading", { name: uploading })}
          </div>
        ) : (
          <SourcePanel
            label={label}
            accept={ACCEPT[block.kind]}
            t={t}
            allowUpload
            initialUrl={pending ? "" : block.source === "external" ? block.url : ""}
            onUrl={(url) => setSource({ url })}
            onFile={upload}
            onCancel={() => (pending ? editor.discardPending(block.id) : setReplacing(false))}
          />
        )}
        {error ? <div className="nb-source-error">{error}</div> : null}
      </div>
    );
  }

  const openOriginal = (): void => {
    const show = (url: string): void => void window.open(url, "_blank", "noreferrer");
    if (block.source === "external") show(block.url);
    else void fresh({ blockId: block.id }).then(show, () => show(block.url));
  };
  const inFlight = block.uploadId?.startsWith(UPLOADING_PREFIX) === true;
  const saveCaption = (): void => {
    if (captionDraft === segmentsText(caption)) return;
    editor.patchBlock(block, { ...block, caption: captionDraft === "" ? [] : plainSegments(captionDraft) } as NotionBlockModel);
  };
  return (
    <figure className={`nb-media nb-media-editable nb-media-${block.kind}`}>
      <div className="nb-media-frame">
        <MediaContent block={block} t={t} />
        {inFlight ? (
          <span className="nb-media-progress" role="status" aria-label={t("knowledgeMediaUploading", { name: "name" in block ? block.name : "" })}>
            <span className="nb-spinner" aria-hidden="true" />
          </span>
        ) : null}
        <div className="nb-media-tools">
          {block.kind !== "file" && caption.length === 0 ? (
            <button type="button" title={t("knowledgeMediaCaption")} aria-label={t("knowledgeMediaCaption")} onClick={() => setCaptioning(true)}>
              <Icon name="text" size={15} />
            </button>
          ) : null}
          <button type="button" title={t("knowledgeMediaReplace")} aria-label={t("knowledgeMediaReplace")} onClick={() => setReplacing(true)}>
            <Icon name="swap" size={15} />
          </button>
          {block.kind === "file" || block.kind === "pdf" ? null : (
            <button type="button" title={t("knowledgeMediaOpen")} aria-label={t("knowledgeMediaOpen")} onClick={openOriginal}>
              <Icon name="external-link" size={15} />
            </button>
          )}
        </div>
      </div>
      {block.kind !== "file" && (captioning || caption.length > 0) ? (
        <input
          className="nb-media-caption"
          autoFocus={captioning}
          value={captionDraft}
          placeholder={t("knowledgeMediaCaption")}
          onChange={(event) => setCaptionDraft(event.target.value)}
          onBlur={() => {
            setCaptioning(false);
            saveCaption();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
          }}
        />
      ) : null}
    </figure>
  );
}

/** 书签与嵌入:展示 + 改链接;占位块先填链接。 */
export function LinkCardView({
  block,
  t,
  editor,
}: {
  block: Extract<NotionBlockModel, { kind: "bookmark" | "embed" }>;
  t: Translate;
  editor: MediaEditor;
}): ReactNode {
  const pending = isLocalPending(block);
  const [editing, setEditing] = useState(false);
  const label = t(block.kind === "bookmark" ? "knowledgeTypeBookmark" : "knowledgeTypeEmbed");
  if (pending || editing) {
    return (
      <SourcePanel
        label={label}
        t={t}
        allowUpload={false}
        initialUrl={block.url}
        onUrl={(url) => {
          setEditing(false);
          editor.patchBlock(block, { ...block, url });
        }}
        onCancel={() => (pending ? editor.discardPending(block.id) : setEditing(false))}
      />
    );
  }
  const host = hostOf(block.url);
  const video = block.kind === "embed" ? videoEmbedUrl(block.url) : null;
  return (
    <div className="nb-linkcard">
      {block.kind === "embed" ? (
        <iframe
          className={video ? "nb-video-embed" : "nb-embed-frame"}
          src={video ?? block.url}
          title={host}
          loading="lazy"
          allow="fullscreen; picture-in-picture"
          sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
        />
      ) : null}
      <BookmarkCard url={block.url} title={segmentsText(block.caption ?? [])} />
      <div className="nb-media-tools">
        <button type="button" title={t("knowledgeMediaEditLink")} aria-label={t("knowledgeMediaEditLink")} onClick={() => setEditing(true)}>
          <Icon name="pencil" size={15} />
        </button>
      </div>
    </div>
  );
}

/** 链接卡:站点首字母色块 + 标题 + 域名。不向第三方取图标,避免泄露正在看的内容。 */
export function BookmarkCard({ url, title }: { url: string; title: string }): ReactNode {
  const host = hostOf(url).replace(/^www\./u, "");
  return (
    <a className="nb-bookmark" href={url} target="_blank" rel="noreferrer">
      <span className="nb-bookmark-mark" aria-hidden="true">
        {(host[0] ?? "·").toUpperCase()}
      </span>
      <span className="nb-bookmark-text">
        <span className="nb-bookmark-title">{title || readableUrl(url)}</span>
        <span className="nb-bookmark-url">{host}</span>
      </span>
      <Icon name="external-link" size={14} />
    </a>
  );
}

/** 没有标题的链接:去掉协议和尾部斜杠,中文路径还原成可读文字。 */
function readableUrl(url: string): string {
  const bare = url.replace(/^https?:\/\/(www\.)?/iu, "").replace(/\/$/u, "");
  try {
    return decodeURI(bare);
  } catch {
    return bare;
  }
}

/** 公式块:展示 LaTeX,点一下编辑(⌘Enter 保存,Esc 取消)。 */
export function EquationView({
  block,
  t,
  editor,
}: {
  block: Extract<NotionBlockModel, { kind: "equation" }>;
  t: Translate;
  editor: MediaEditor;
}): ReactNode {
  const pending = isLocalPending(block);
  const [editing, setEditing] = useState(pending);
  const [value, setValue] = useState(block.expression);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (editing) area.current?.focus();
  }, [editing]);
  const done = (): void => {
    const next = value.trim();
    setEditing(false);
    if (next === "") {
      if (pending) editor.discardPending(block.id);
      else setValue(block.expression);
      return;
    }
    if (next !== block.expression) editor.patchBlock(block, { ...block, expression: next });
  };
  if (editing) {
    return (
      <div className="nb-equation-block-edit" onMouseDown={(event) => event.stopPropagation()}>
        <textarea
          ref={area}
          value={value}
          placeholder={t("knowledgeEquationPlaceholder")}
          rows={Math.max(2, value.split("\n").length)}
          onChange={(event) => setValue(event.target.value)}
          onBlur={done}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              done();
            } else if (event.key === "Escape") {
              event.preventDefault();
              if (pending) editor.discardPending(block.id);
              setValue(block.expression);
              setEditing(false);
            }
          }}
        />
        {value.trim() !== "" ? (
          <div className="nb-equation-preview" dangerouslySetInnerHTML={{ __html: renderMath(value, true) }} />
        ) : null}
        <span className="nb-edit-hint">{t("knowledgeEquationHint")}</span>
      </div>
    );
  }
  return (
    <div
      className="nb-equation nb-equation-block"
      role="button"
      tabIndex={0}
      title={block.expression}
      onClick={() => setEditing(true)}
      dangerouslySetInnerHTML={{ __html: renderMath(block.expression, true) }}
    />
  );
}

/** 目录:当前页面的标题列表,点击滚到对应标题。 */
export function TocView({ t }: { t: Translate }): ReactNode {
  const headings = collectHeadings(useContext(PageBlocksContext));
  if (headings.length === 0) return <div className="nb-toc is-empty">{t("knowledgeTocEmpty")}</div>;
  const shallowest = Math.min(...headings.map((heading) => heading.level));
  return (
    <nav className="nb-toc" aria-label={t("knowledgeTypeToc")}>
      {headings.map((heading) => (
        <button key={heading.id} type="button" style={{ paddingLeft: `${(heading.level - shallowest) * 18 + 8}px` }} onClick={() => jumpToBlock(heading.id)}>
          {heading.text || t("knowledgeUntitled")}
        </button>
      ))}
    </nav>
  );
}

/** 面包屑:从根页面到当前页面的路径。 */
export function BreadcrumbView({ t, editor }: { t: Translate; editor: MediaEditor }): ReactNode {
  // 目录变了(改名、移动)要跟着重画。
  useContext(PageIndexContext);
  const path = editor.pagePath();
  return (
    <nav className="nb-breadcrumb">
      {path.map((node, index) => (
        <span key={node.id}>
          {index > 0 ? <span className="nb-breadcrumb-sep">/</span> : null}
          <button type="button" onClick={() => editor.openPage(node.id)}>
            <PageGlyph icon={node.icon} object="page" /> {node.title || t("knowledgeUntitled")}
          </button>
        </span>
      ))}
    </nav>
  );
}

/** 页面链接:占位块先选页面;已有的点击在应用内打开。 */
export function LinkToPageView({
  block,
  t,
  editor,
}: {
  block: Extract<NotionBlockModel, { kind: "link_to_page" }>;
  t: Translate;
  editor: MediaEditor;
}): ReactNode {
  const target = useContext(PageIndexContext).get(block.targetId ?? "");
  if (isLocalPending(block)) {
    return (
      <PagePicker
        t={t}
        editor={editor}
        onPick={(page) => editor.patchBlock(block, { ...block, targetId: page.id, targetKind: page.object })}
        onCancel={() => editor.discardPending(block.id)}
      />
    );
  }
  return (
    <button type="button" className="nb-page-link" onClick={() => block.targetId && editor.openPage(block.targetId)}>
      <PageGlyph icon={target?.icon} object={block.targetKind === "database" ? "database" : "page"} />
      <span className="nb-page-link-title">{target?.title || t("knowledgeUntitled")}</span>
      <Icon name="external-link" size={13} />
    </button>
  );
}

export function PagePicker({
  t,
  editor,
  onPick,
  onCancel,
}: {
  t: Translate;
  editor: MediaEditor;
  onPick: (page: { id: string; object: "page" | "database" }) => void;
  onCancel: () => void;
}): ReactNode {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const options = editor.mentionPages(query);
  return (
    <div className="nb-source nb-page-picker" onMouseDown={(event) => event.stopPropagation()}>
      <input
        autoFocus
        value={query}
        placeholder={t("knowledgeLinkToPageSearch")}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            onCancel();
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            if (options.length > 0) setActive((value) => (value + step + options.length) % options.length);
          }
          else if (event.key === "Enter") {
            event.preventDefault();
            const option = options[active];
            if (option) onPick(option);
          }
        }}
      />
      {options.length === 0 ? <div className="nb-slash-empty">{t("knowledgeMentionEmpty")}</div> : null}
      {options.map((option, index) => (
        <button
          key={option.id}
          type="button"
          ref={index === active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
          className={"nb-slash-item" + (index === active ? " is-active" : "")}
          onMouseEnter={() => setActive(index)}
          onClick={() => onPick(option)}
        >
          <span className="nb-slash-glyph">
            <PageGlyph icon={editor.pageTitle(option.id)?.icon} object={option.object} />
          </span>
          <span className="nb-slash-label">{option.title}</span>
        </button>
      ))}
    </div>
  );
}

/** emoji 选择器:按名字搜(中英文),搜不到时可以直接填一个;可移除。 */
export function EmojiPicker({
  t,
  onPick,
  onRemove,
  onClose,
}: {
  t: Translate;
  onPick: (emoji: string) => void;
  onRemove?: (() => void) | undefined;
  onClose: () => void;
}): ReactNode {
  const [query, setQuery] = useState("");
  const found = searchEmoji(query, 200);
  // 输入框里直接贴了 emoji 就用它。
  const typed = /\p{Extended_Pictographic}/u.test(query) ? (Array.from(new Intl.Segmenter().segment(query.trim()))[0]?.segment ?? null) : null;
  return (
    <MenuPanel className="nb-emoji-picker" label={t("knowledgeEmojiCustom")} onClose={onClose}>
      <div className="nb-emoji-head">
        <input
          autoFocus
          value={query}
          placeholder={t("knowledgeEmojiCustom")}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            const picked = typed ?? found[0]?.emoji;
            if (picked) onPick(picked);
          }}
        />
        {onRemove ? (
          <button type="button" onClick={onRemove}>
            {t("knowledgeEmojiRemove")}
          </button>
        ) : null}
      </div>
      <div className="nb-emoji-grid">
        {typed ? (
          <button type="button" onClick={() => onPick(typed)}>
            {typed}
          </button>
        ) : (
          found.map(({ emoji, name }) => (
            <button key={emoji} type="button" title={name} onClick={() => onPick(emoji)}>
              {emoji}
            </button>
          ))
        )}
      </div>
      {!typed && found.length === 0 ? <div className="nb-slash-empty">{t("knowledgeEmojiEmpty")}</div> : null}
    </MenuPanel>
  );
}

/** 接口不支持编辑的块:看得到内容,悬停说明只读原因。 */
export function ReadOnlyNote({ t }: { t: Translate }): ReactNode {
  return <span className="nb-readonly-note">{t("knowledgeReadOnlyBlock")}</span>;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 段落文本(标签页标签用)。 */
export function labelOf(block: NotionBlockModel): NotionSegment[] {
  return segmentsOf(block);
}
