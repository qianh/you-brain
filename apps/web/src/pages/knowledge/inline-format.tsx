import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { NotionSegment } from "@you-brain/core/http/types.js";

import { Icon } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";
import { parseLocalPath } from "../../lib/local-path.js";
import { colorClass } from "./dom-text.js";
import { PageGlyph } from "./page-tree.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** Notion 的 10 种文字色与 9 种背景色(与接口的 color 取值一致)。 */
export const TEXT_COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
const COLOR_LABELS: Record<(typeof TEXT_COLORS)[number], MessageKey> = {
  default: "knowledgeColorDefault",
  gray: "knowledgeColorGray",
  brown: "knowledgeColorBrown",
  orange: "knowledgeColorOrange",
  yellow: "knowledgeColorYellow",
  green: "knowledgeColorGreen",
  blue: "knowledgeColorBlue",
  purple: "knowledgeColorPurple",
  pink: "knowledgeColorPink",
  red: "knowledgeColorRed",
};

export type InlineCommand = "bold" | "italic" | "underline" | "strikeThrough" | "code" | "equation";

/** 补全并校验链接:只收 http(s)/mailto/tel;没写协议的补 https://,本地路径返回 null。 */
export function normalizeLinkUrl(value: string): string | null {
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(value)?.[1]?.toLowerCase();
  if (scheme !== undefined) {
    // "localhost:3000" 这类 host:port 也会被当成协议,交给下面按无协议处理。
    if (scheme === "http" || scheme === "https") return URL.canParse(value) ? value : null;
    if (scheme === "mailto" || scheme === "tel") return value.length > scheme.length + 1 ? value : null;
    if (!/^[a-z0-9.-]+:\d+(\/|$)/iu.test(value)) return null;
  }
  if (/^[/~.\\]/u.test(value) || /\s/u.test(value)) return null;
  const candidate = `https://${value}`;
  if (!URL.canParse(candidate)) return null;
  const host = new URL(candidate).hostname;
  return host.includes(".") || host === "localhost" ? candidate : null;
}

/** 文字色与背景色的色板。 */
export function ColorGrid({ t, current, onColor }: { t: Translate; current: string | null; onColor: (color: string) => void }): ReactNode {
  const row = (colors: readonly string[]): ReactNode => (
    <div className="nb-color-grid">
      {colors.map((color) => {
        const label = t(COLOR_LABELS[color.replace(/_background$/u, "") as (typeof TEXT_COLORS)[number]]);
        return (
          <button key={color} type="button" className={color === current ? "is-on" : ""} aria-label={label} aria-pressed={color === current} title={label} onClick={() => onColor(color)}>
            <span className={`nb-color-swatch ${colorClass(color)}`}>A</span>
          </button>
        );
      })}
    </div>
  );
  return (
    <div className="nb-colors">
      <div className="nb-floatbar-group">{t("knowledgeColorText")}</div>
      {row(TEXT_COLORS)}
      <div className="nb-floatbar-group">{t("knowledgeColorBackground")}</div>
      {row(TEXT_COLORS.filter((color) => color !== "default").map((color) => `${color}_background`))}
    </div>
  );
}

/** 选中文字时浮在上方的格式栏。按钮按下不抢焦点,选区保持不变。 */
export function FormatBar({
  x,
  y,
  t,
  initialPanel,
  selected,
  onCommand,
  onLink,
  onLocalPath,
  onColor,
}: {
  x: number;
  y: number;
  t: Translate;
  /** ⌘K 打开时直接进入链接输入。 */
  initialPanel?: "link" | null | undefined;
  /** 当前选中的文字片段:按钮按它们的格式显示按下状态。 */
  selected: readonly NotionSegment[];
  onCommand: (command: InlineCommand) => void;
  onLink: (url: string | null) => void;
  onLocalPath: (path: string) => void;
  onColor: (color: string) => void;
}): ReactNode {
  const currentHref = selected.find((segment) => segment.href)?.href ?? null;
  const every = (test: (segment: NotionSegment) => boolean): boolean => selected.length > 0 && selected.every(test);
  const color = selected[0]?.color ?? "default";
  const bar = useRef<HTMLDivElement>(null);
  // 靠近窗口边缘时往里收;上方放不下就放到选区下面。
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const half = el.offsetWidth / 2;
    el.style.left = `${Math.min(Math.max(x, half + 8), window.innerWidth - half - 8)}px`;
    el.style.top = `${y - el.offsetHeight < 8 ? y + el.offsetHeight + 44 : y}px`;
  }, [x, y]);
  const [panel, setPanel] = useState<"link" | "color" | null>(initialPanel ?? null);
  const [url, setUrl] = useState(currentHref ?? "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (panel === "link") input.current?.focus();
  }, [panel]);
  const [invalid, setInvalid] = useState(false);
  const submitLink = (): void => {
    const value = url.trim();
    if (value === "") {
      onLink(null);
      setPanel(null);
      return;
    }
    // 本地路径:Notion 不收 file 链接,存成行内代码,桌面端点击打开。
    const localPath = parseLocalPath(value);
    if (localPath) {
      onLocalPath(localPath);
      setPanel(null);
      return;
    }
    const normalized = normalizeLinkUrl(value);
    // 其余 Notion 不收的写法:留在输入框里提示,不要写进去再保存失败。
    if (normalized === null) {
      setInvalid(true);
      return;
    }
    onLink(normalized);
    setPanel(null);
  };
  const keep = (event: React.MouseEvent): void => {
    // 链接输入框要能点进去;其余按钮按下时不让编辑区失焦。
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  };
  const button = (command: InlineCommand, face: ReactNode, title: string, on: boolean): ReactNode => (
    <button type="button" title={title} aria-pressed={on} className={on ? "is-on" : ""} onClick={() => onCommand(command)}>
      {face}
    </button>
  );
  return (
    <div ref={bar} className="nb-floatbar" style={{ left: x, top: y }} role="toolbar" onMouseDown={keep}>
      {button("bold", <strong>B</strong>, `${t("knowledgeFormatBold")} ⌘B`, every((segment) => segment.bold))}
      {button("italic", <em>I</em>, `${t("knowledgeFormatItalic")} ⌘I`, every((segment) => segment.italic))}
      {button("underline", <u>U</u>, `${t("knowledgeFormatUnderline")} ⌘U`, every((segment) => segment.underline))}
      {button("strikeThrough", <s>S</s>, `${t("knowledgeFormatStrike")} ⌘⇧S`, every((segment) => segment.strikethrough))}
      <span className="nb-floatbar-sep" />
      {button("code", <Icon name="code" size={15} />, `${t("knowledgeFormatCode")} ⌘E`, every((segment) => segment.code))}
      {button("equation", <Icon name="sigma" size={15} />, `${t("knowledgeFormatEquation")} ⌘⇧E`, false)}
      <button
        type="button"
        title={`${t("knowledgeFormatLink")} ⌘K`}
        aria-label={t("knowledgeFormatLink")}
        className={panel === "link" || currentHref ? "is-on" : ""}
        onClick={() => setPanel(panel === "link" ? null : "link")}
      >
        <Icon name="link" size={15} />
      </button>
      <span className="nb-floatbar-sep" />
      <button
        type="button"
        title={t("knowledgeFormatColor")}
        aria-label={t("knowledgeFormatColor")}
        className={panel === "color" ? "is-on" : ""}
        onClick={() => setPanel(panel === "color" ? null : "color")}
      >
        <span className={`nb-color-swatch ${colorClass(color)}`}>A</span>
      </button>
      {panel === "link" ? (
        <form
          className="nb-floatbar-panel nb-floatbar-link"
          onSubmit={(event) => {
            event.preventDefault();
            submitLink();
          }}
        >
          <input
            ref={input}
            value={url}
            placeholder={t("knowledgeLinkPlaceholder")}
            aria-invalid={invalid || undefined}
            onChange={(event) => {
              setUrl(event.target.value);
              setInvalid(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") setPanel(null);
              // 回车自己处理(不靠表单的隐式提交);输入法选词的回车不算。
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submitLink();
              }
            }}
          />
          {invalid ? <span className="nb-floatbar-hint">{t("knowledgeLinkInvalid")}</span> : null}
          {currentHref ? (
            <button type="button" className="nb-floatbar-text" onClick={() => onLink(null)}>
              {t("knowledgeLinkRemove")}
            </button>
          ) : null}
        </form>
      ) : null}
      {panel === "color" ? (
        <div className="nb-floatbar-panel nb-floatbar-colors">
          <ColorGrid t={t} current={color} onColor={onColor} />
        </div>
      ) : null}
    </div>
  );
}

export interface MentionOption {
  key: string;
  label: string;
  hint: string;
  /** 页面自己的 emoji 图标。 */
  icon?: string | null | undefined;
  mention: Record<string, unknown>;
}

/** 输入 @ 后弹出的提及菜单:页面(按标题过滤)与日期。 */
export function MentionMenu({
  options,
  active,
  flip,
  t,
  onHover,
  onPick,
}: {
  options: readonly MentionOption[];
  active: number;
  flip: boolean;
  t: Translate;
  onHover: (index: number) => void;
  onPick: (option: MentionOption) => void;
}): ReactNode {
  return (
    <div className={"nb-slash-menu" + (flip ? " is-flip" : "")} onMouseDown={(event) => event.preventDefault()}>
      {options.length === 0 ? (
        <div className="nb-slash-empty">{t("knowledgeMentionEmpty")}</div>
      ) : (
        options.map((option, index) => (
          <button
            key={option.key}
            type="button"
            role="menuitem"
            ref={index === active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
            className={"nb-slash-item" + (index === active ? " is-active" : "")}
            onMouseMove={() => index !== active && onHover(index)}
            onClick={() => onPick(option)}
          >
            {option.mention.type === "emoji" ? null : (
              <span className="nb-slash-glyph">
                {option.mention.type === "page" || option.mention.type === "database" ? (
                  <PageGlyph icon={option.icon} object={option.mention.type} />
                ) : (
                  <Icon name={option.mention.type === "date" ? "calendar" : "user"} size={15} />
                )}
              </span>
            )}
            <span className="nb-slash-label">{option.label}</span>
            {option.hint !== "" ? <span className="nb-slash-hint">{option.hint}</span> : null}
          </button>
        ))
      )}
    </div>
  );
}

/** 本地日期 YYYY-MM-DD(Notion 日期提及用)。 */
export function localDate(offsetDays = 0): string {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 「:」emoji 候选:英文名 + 中文关键词(不引第三方表)。 */
const EMOJI_NAMES: ReadonlyArray<[string, string]> = [
  ["😀", "smile grin 笑 开心"], ["😂", "joy laugh 笑哭"], ["🙂", "slightly smile 微笑"], ["😉", "wink 眨眼"],
  ["😍", "heart eyes love 喜欢"], ["🤔", "thinking think 思考"], ["😅", "sweat 尴尬 汗"], ["😭", "cry sob 哭"],
  ["😡", "angry rage 生气"], ["😴", "sleep 困 睡"], ["😎", "cool sunglasses 酷"], ["🤯", "mind blown 震惊"],
  ["👍", "thumbsup +1 like 赞 好"], ["👎", "thumbsdown -1 踩"], ["👏", "clap 鼓掌"], ["🙏", "pray thanks 谢谢 拜托"],
  ["👀", "eyes look 看"], ["💪", "muscle strong 加油"], ["🤝", "handshake deal 合作"], ["👋", "wave hello 你好 再见"],
  ["❤️", "heart love 爱心"], ["🔥", "fire hot 火"], ["⭐", "star 星"], ["✨", "sparkles 闪"],
  ["🎉", "tada party celebrate 庆祝"], ["✅", "check done yes 完成 对"], ["❌", "x cross no 错"], ["⚠️", "warning 警告 注意"],
  ["❗", "exclamation important 重要"], ["❓", "question 问题"], ["💡", "bulb idea 想法 灵感"], ["📌", "pin 置顶 钉"],
  ["📎", "paperclip attach 附件"], ["📝", "memo note 笔记 记录"], ["📄", "page doc 文档"], ["📁", "folder 文件夹"],
  ["📊", "chart bar 图表 数据"], ["📈", "chart up 增长"], ["📉", "chart down 下降"], ["📅", "calendar date 日历 日期"],
  ["⏰", "alarm clock 闹钟 提醒"], ["⏳", "hourglass wait 等待"], ["🚀", "rocket launch 发布 上线"], ["🎯", "target goal 目标"],
  ["🧠", "brain 大脑 思考"], ["🛠", "tools 工具"], ["⚙️", "gear settings 设置"], ["🔒", "lock 锁 安全"],
  ["🔑", "key 钥匙"], ["🐛", "bug 缺陷"], ["💰", "money 钱"], ["🏠", "home house 家"],
  ["🌱", "seedling grow 成长"], ["☕", "coffee 咖啡"], ["🍀", "clover luck 幸运"], ["💬", "speech comment 评论 消息"],
  ["📣", "megaphone announce 公告"], ["🔗", "link 链接"], ["🧩", "puzzle 拼图"], ["🌐", "globe web 网络"],
  ["📚", "books 书 学习"], ["✏️", "pencil edit 编辑"], ["🗑", "trash delete 删除"], ["🔍", "search 搜索"],
  ["⬆️", "up 上"], ["⬇️", "down 下"], ["➡️", "right arrow 右"], ["⬅️", "left arrow 左"],
  ["💯", "100 perfect 满分"], ["🆗", "ok 好的"], ["🆕", "new 新"], ["🔴", "red circle 红"],
  ["🟢", "green circle 绿"], ["🟡", "yellow circle 黄"], ["🔵", "blue circle 蓝"], ["⚡", "zap lightning 快 闪电"],
];

export function searchEmoji(query: string, limit = 12): Array<{ emoji: string; name: string }> {
  const needle = query.trim().toLowerCase();
  return EMOJI_NAMES.filter(([, names]) => needle === "" || names.toLowerCase().split(" ").some((name) => name.startsWith(needle) || (needle.length > 1 && name.includes(needle))))
    .slice(0, limit)
    .map(([emoji, names]) => ({ emoji, name: names.split(" ")[0] ?? "" }));
}
