import type { ReactNode } from "react";

import { Icon, type IconName } from "../../components/icons.js";
import { Menu, type MenuItem } from "../../components/menu.js";
import type { MessageKey } from "../../i18n/messages.js";
import { PageGlyph } from "./page-tree.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface Crumb {
  id: string;
  title: string;
  icon: string | null;
  object: "page" | "database";
}

/** 路径太深时中间几级收进「…」菜单:保留最上级和最后两级。 */
const MAX_CRUMBS = 4;

/** 正文顶部的细条:面包屑、保存状态、大纲/宽度开关和页面菜单;滚动时一直在。 */
export function PageBar({
  path,
  untitled,
  saveState,
  editedAt,
  scrolled,
  sidebarHidden,
  onToggleSidebar,
  compact,
  compactOutline,
  onSearch,
  outline,
  onToggleOutline,
  wide,
  onToggleWide,
  menu,
  onOpen,
  t,
}: {
  path: readonly Crumb[];
  untitled: string;
  saveState: "idle" | "saving" | "error";
  /** 「编辑于 x 分钟前」;没有就不显示。 */
  editedAt: string | null;
  scrolled: boolean;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  compact: boolean;
  compactOutline: ReactNode;
  onSearch: () => void;
  /** null:这一页没有大纲(标题太少、数据库),不显示开关。 */
  outline: boolean | null;
  onToggleOutline: () => void;
  /** null:窄屏、数据库整页本来就铺满,不显示开关。 */
  wide: boolean | null;
  onToggleWide: () => void;
  menu: readonly MenuItem[];
  onOpen: (id: string) => void;
  t: Translate;
}): ReactNode {
  const hidden = compact ? path.slice(0, -1) : path.length > MAX_CRUMBS ? path.slice(1, -2) : [];
  const crumb = (node: Crumb, last: boolean): ReactNode => (
    <button key={node.id} type="button" aria-current={last ? "page" : undefined} className={"knowledge-crumb" + (last ? " is-current" : "")} title={node.title || untitled} onClick={() => onOpen(node.id)}>
      <PageGlyph icon={node.icon} object={node.object} />
      <span>{node.title || untitled}</span>
    </button>
  );
  const tool = (icon: IconName, label: string, on: boolean, onClick: () => void): ReactNode => (
    <button type="button" className={"knowledge-bar-button" + (on ? " is-on" : "")} aria-label={label} aria-pressed={on} title={label} onClick={onClick}>
      <Icon name={icon} size={16} />
    </button>
  );
  const visible = compact ? path.slice(-1) : hidden.length > 0 ? [path[0]!, ...path.slice(-2)] : path;
  const sidebarLabel = t(sidebarHidden ? "knowledgeSidebarShow" : "knowledgeSidebarHide");
  return (
    <header className="knowledge-bar" data-scrolled={scrolled ? "true" : "false"}>
      <button type="button" className="knowledge-bar-button" aria-controls="knowledge-sidebar" aria-expanded={!sidebarHidden} aria-label={sidebarLabel} title={`${sidebarLabel} ⌘\\`} onClick={onToggleSidebar}>
        <Icon name="panel-left" size={16} />
      </button>
      <nav className="knowledge-crumbs" aria-label={t("knowledgeTypeBreadcrumb")}>
        {visible.map((node, index) => (
          <span key={node.id} className="knowledge-crumb-item">
            {index > 0 ? <span className="knowledge-crumb-sep" aria-hidden="true">/</span> : null}
            {index === (compact ? 0 : 1) && hidden.length > 0 ? (
              <>
                <Menu
                  label={t("knowledgeTypeBreadcrumb")}
                  trigger={<button type="button" className="knowledge-crumb" aria-label={t("knowledgeCrumbMore")} title={t("knowledgeCrumbMore")}><Icon name="more" size={14} /></button>}
                  items={hidden.map((entry) => ({ id: entry.id, label: entry.title || untitled, icon: <PageGlyph icon={entry.icon} object={entry.object} />, onSelect: () => onOpen(entry.id) }))}
                />
                <span className="knowledge-crumb-sep" aria-hidden="true">/</span>
              </>
            ) : null}
            {crumb(node, index === visible.length - 1)}
          </span>
        ))}
      </nav>
      <div className="knowledge-bar-side">
        <span className="knowledge-save-state" data-state={saveState} role="status">
          {saveState === "saving" ? t("knowledgeSaving") : saveState === "error" ? t("knowledgeSaveFailed") : editedAt}
        </span>
        {sidebarHidden ? (
          <button type="button" className="knowledge-bar-button" aria-label={t("knowledgeSwitcherTitle")} title={`${t("knowledgeSwitcherTitle")} ⌘P`} onClick={onSearch}>
            <Icon name="search" size={16} />
          </button>
        ) : null}
        {compactOutline}
        {outline === null ? null : tool("outline", t(outline ? "knowledgeOutlineHide" : "knowledgeOutlineShow"), outline, onToggleOutline)}
        {wide === null ? null : tool("width", t(wide ? "knowledgeWideOff" : "knowledgeWideOn"), wide, onToggleWide)}
        {menu.length > 0 ? (
          <Menu
            label={t("knowledgePageMenu")}
            trigger={
              <button type="button" className="knowledge-bar-button" aria-label={t("knowledgePageMenu")} title={t("knowledgePageMenu")}>
                <Icon name="more" size={16} />
              </button>
            }
            items={menu}
          />
        ) : null}
      </div>
    </header>
  );
}
