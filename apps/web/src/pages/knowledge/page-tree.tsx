import { createContext, memo, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import type { NotionBlockModel, NotionTreeNodeView } from "@you-brain/core/http/types.js";

import { Icon } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";
import type { FlatPage } from "./logic.js";
import { MenuPanel } from "./menu-panel.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** 目录里的所有页面(按 id):正文里的子页面、页面链接靠它显示最新的标题和图标。 */
export const PageIndexContext = createContext<ReadonlyMap<string, FlatPage>>(new Map());
/** 当前页的全部块:目录块靠它跟着标题变化。 */
export const PageBlocksContext = createContext<readonly NotionBlockModel[]>([]);

/** 页面/数据库的小图标:有 emoji 用 emoji,没有就用统一的线性图标。 */
/** 文件夹类 emoji 只在显示时换成跟随主题色的图标,Notion 里的内容不动。 */
const FOLDER_EMOJI: ReadonlySet<string> = new Set(["📁", "📂", "🗂", "🗃"]);

export function isFolderIcon(icon: string | null | undefined): boolean {
  return FOLDER_EMOJI.has((icon ?? "").replace("\uFE0F", ""));
}

export function PageGlyph({ icon, object, open = false }: { icon: string | null | undefined; object: "page" | "database"; open?: boolean }): ReactNode {
  if (isFolderIcon(icon)) {
    return (
      <span className="knowledge-glyph is-folder">
        <Icon name={open ? "folder-open" : "folder"} size={16} />
      </span>
    );
  }
  if (icon) return <span className="knowledge-glyph">{icon}</span>;
  return (
    <span className="knowledge-glyph is-default">
      <Icon name={object === "database" ? "table" : "file"} size={15} />
    </span>
  );
}

export interface PageTreeActions {
  toggle(id: string): void;
  open(id: string): void;
  dragStart(event: ReactPointerEvent, node: { id: string; title: string; object: string }): void;
  createChild(parentId: string): void;
  rename(id: string, current: string): void;
  remove(id: string): void;
  duplicate(id: string): void;
}

/** 侧栏目录:整行可点、悬停出「新建子页面」和「⋯」,右键也能打开菜单。 */
export const PageTree = memo(function PageTree({
  nodes,
  selectedId,
  collapsed,
  dragId,
  dropTargetId,
  untitled,
  busy,
  actions,
  t,
}: {
  nodes: readonly NotionTreeNodeView[];
  selectedId: string | null;
  collapsed: ReadonlySet<string>;
  /** 正在被拖的页面、当前悬停的可放置目标;松手即移动。 */
  dragId: string | null;
  dropTargetId: string | null;
  untitled: string;
  busy: boolean;
  actions: PageTreeActions;
  t: Translate;
}): ReactNode {
  const [menu, setMenu] = useState<{ node: NotionTreeNodeView; x: number; y: number } | null>(null);

  const render = (list: readonly NotionTreeNodeView[], depth: number): ReactNode =>
    list.map((node) => {
      const hasChildren = node.children.length > 0;
      const open = hasChildren && !collapsed.has(node.id);
      const classes = [
        "knowledge-tree-row",
        node.id === selectedId ? "is-active" : "",
        menu?.node.id === node.id ? "is-menu-open" : "",
        dropTargetId === node.id ? "is-drop-target" : "",
        dragId === node.id ? "is-dragging" : "",
      ];
      return (
        <div key={node.id} className="knowledge-tree-node">
          <div
            className={classes.filter(Boolean).join(" ")}
            data-tree-id={node.id}
            style={{ paddingLeft: `${4 + depth * 16}px` }}
            onContextMenu={(event) => {
              event.preventDefault();
              setMenu({ node, x: event.clientX, y: event.clientY });
            }}
          >
            {hasChildren ? (
              <button
                type="button"
                className={"knowledge-caret" + (open ? " is-open" : "")}
                aria-label={t(open ? "knowledgeToggleCollapse" : "knowledgeToggleExpand")}
                aria-expanded={open}
                onClick={() => actions.toggle(node.id)}
              >
                <Icon name="chevron-right" size={12} />
              </button>
            ) : (
              <span className="knowledge-caret is-leaf" />
            )}
            <button
              type="button"
              className="knowledge-tree-item"
              aria-current={node.id === selectedId ? "page" : undefined}
              aria-expanded={hasChildren ? open : undefined}
              title={node.title || untitled}
              onKeyDown={(event) => {
                if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({ node, x: rect.left, y: rect.bottom + 4 });
              }}
              onClick={() => actions.open(node.id)}
              onPointerDown={(event) => actions.dragStart(event, node)}
            >
              <PageGlyph icon={node.icon} object={node.object} open={open} />
              <span className="knowledge-tree-title">{node.title || untitled}</span>
            </button>
            <span className="knowledge-tree-tools">
              <button
                type="button"
                aria-label={t("knowledgePageMenu")}
                aria-haspopup="menu"
                aria-expanded={menu?.node.id === node.id}
                title={t("knowledgePageMenu")}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenu({ node, x: rect.left, y: rect.bottom + 4 });
                }}
              >
                <Icon name="more" size={14} />
              </button>
              {node.object === "page" ? (
                <button type="button" aria-label={t("knowledgeNewSubpage")} title={t("knowledgeNewSubpage")} disabled={busy} onClick={() => actions.createChild(node.id)}>
                  <Icon name="plus" size={14} />
                </button>
              ) : null}
            </span>
          </div>
          {open ? (
            <div className="knowledge-tree-children" style={{ "--tree-guide": `${13 + depth * 16}px` } as CSSProperties}>
              {render(node.children, depth + 1)}
            </div>
          ) : null}
        </div>
      );
    });

  const target = menu?.node;
  const pick = (action: () => void) => (): void => {
    setMenu(null);
    action();
  };
  return (
    <>
      {render(nodes, 0)}
      {menu && target ? (
        <MenuPanel at={{ x: menu.x, y: menu.y }} label={t("knowledgePageMenu")} onClose={() => setMenu(null)}>
          <button type="button" role="menuitem" disabled={busy || target.object !== "page"} onClick={pick(() => actions.createChild(target.id))}>
            <Icon name="plus" size={15} /> {t("knowledgeNewSubpage")}
          </button>
          <button type="button" role="menuitem" disabled={busy} onClick={pick(() => actions.rename(target.id, target.title))}>
            <Icon name="pencil" size={15} /> {t("knowledgeRename")}
          </button>
          <button type="button" role="menuitem" disabled={busy || target.object !== "page"} onClick={pick(() => actions.duplicate(target.id))}>
            <Icon name="copy" size={15} /> {t("knowledgeDuplicate")}
          </button>
          <div className="nb-menu-sep" role="separator" />
          <button type="button" role="menuitem" className="is-danger" disabled={busy} onClick={pick(() => actions.remove(target.id))}>
            <Icon name="trash" size={15} /> {t("knowledgeDelete")}
          </button>
        </MenuPanel>
      ) : null}
    </>
  );
});
