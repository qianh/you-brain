import { prefs } from "../../lib/prefs.js";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import type { NotionDatabaseView } from "@you-brain/core/http/types.js";

import { Icon, type IconName } from "../../components/icons.js";
import type { MessageKey } from "../../i18n/messages.js";
import { nextIndex } from "../../lib/list-nav.js";
import { normalizeUrl } from "./block-media.js";
import { MenuPanel } from "./menu-panel.js";
import { PageGlyph } from "./page-tree.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

type MenuAnchor = { x: number; y: number };

/** 菜单贴着单元格下沿弹出;按窗口坐标定位,表格横向滚动的容器裁不到它。 */
function below(el: HTMLElement): MenuAnchor {
  const rect = el.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4 };
}

/** 能直接改的列类型;公式、汇总、关联、人员、文件、创建时间等由 Notion 维护。 */
const EDITABLE = new Set(["title", "rich_text", "number", "url", "email", "phone_number", "checkbox", "select", "status", "multi_select", "date"]);
/** 新增列可选的类型(状态列 Notion 接口不能新建)。 */
const NEW_COLUMN_TYPES = ["rich_text", "number", "select", "multi_select", "date", "checkbox", "url", "email", "phone_number"] as const;

/** 列类型的图标和名称;没列出的类型按文本图标、显示接口原名。 */
const COLUMN_TYPES: Record<string, { icon: IconName; label: MessageKey }> = {
  title: { icon: "text", label: "knowledgeDbTypeTitle" },
  rich_text: { icon: "text", label: "knowledgeDbTypeText" },
  number: { icon: "sigma", label: "knowledgeDbTypeNumber" },
  select: { icon: "list", label: "knowledgeDbTypeSelect" },
  status: { icon: "check-square", label: "knowledgeDbTypeStatus" },
  multi_select: { icon: "list", label: "knowledgeDbTypeMultiSelect" },
  date: { icon: "calendar", label: "knowledgeDbTypeDate" },
  checkbox: { icon: "check-square", label: "knowledgeDbTypeCheckbox" },
  url: { icon: "link", label: "knowledgeDbTypeUrl" },
  email: { icon: "link", label: "knowledgeDbTypeEmail" },
  phone_number: { icon: "link", label: "knowledgeDbTypePhone" },
  files: { icon: "paperclip", label: "knowledgeDbTypeFiles" },
  people: { icon: "user", label: "knowledgeDbTypePeople" },
  relation: { icon: "external-link", label: "knowledgeDbTypeRelation" },
  formula: { icon: "sigma", label: "knowledgeDbTypeFormula" },
  rollup: { icon: "sigma", label: "knowledgeDbTypeRollup" },
  created_time: { icon: "calendar", label: "knowledgeDbTypeCreated" },
  last_edited_time: { icon: "calendar", label: "knowledgeDbTypeEdited" },
  created_by: { icon: "user", label: "knowledgeDbTypeCreatedBy" },
  last_edited_by: { icon: "user", label: "knowledgeDbTypeEditedBy" },
};

export function ColumnIcon({ type }: { type: string }): ReactNode {
  return (
    <span className="knowledge-db-type">
      <Icon name={COLUMN_TYPES[type]?.icon ?? "text"} size={14} />
    </span>
  );
}

function typeLabel(type: string, t: Translate): string {
  const known = COLUMN_TYPES[type];
  return known ? t(known.label) : type;
}

const CHIP_TYPES = new Set(["select", "status", "multi_select"]);

export type CellValue = string | boolean | string[] | null;
type Column = NotionDatabaseView["columns"][number];
type Row = NotionDatabaseView["rows"][number];
type ViewKind = "table" | "board" | "gallery" | "list" | "calendar";

const VIEW_ICONS: Record<ViewKind, IconName> = { table: "table", board: "kanban", gallery: "grid", list: "list", calendar: "calendar" };

interface ViewState {
  kind: ViewKind;
  sort: { column: string; dir: "asc" | "desc" } | null;
  groupBy: string | null;
  search: string;
}

function readView(databaseId: string): ViewState {
  try {
    const parsed = JSON.parse(prefs.getItem(`you-brain:knowledge:db-view:${databaseId}`) ?? "null") as Partial<ViewState> | null;
    if (parsed) return { kind: parsed.kind ?? "table", sort: parsed.sort ?? null, groupBy: parsed.groupBy ?? null, search: "" };
  } catch {
    // 读不到就用默认视图。
  }
  return { kind: "table", sort: null, groupBy: null, search: "" };
}

function writeView(databaseId: string, view: ViewState): void {
  try {
    prefs.setItem(`you-brain:knowledge:db-view:${databaseId}`, JSON.stringify({ ...view, search: "" }));
  } catch {
    // 只影响下次打开的默认视图。
  }
}

export function cellText(row: Row, column: Column): string {
  if (column.type === "title") return row.title;
  return row.cells.find((cell) => cell.name === column.name)?.text ?? "";
}

/** 选项标签:颜色跟 Notion 里设的一致。 */
function OptionChip({ column, name }: { column: Pick<Column, "optionColors">; name: string }): ReactNode {
  const color = column.optionColors?.[name] ?? "default";
  return <span className={`knowledge-db-chip${color === "default" ? "" : ` nb-bg-${color} nb-color-${color}`}`}>{name}</span>;
}

function splitOptions(text: string): string[] {
  return text.split(/,\s*/u).filter((part) => part !== "");
}

/** 单选/多选/状态的选项菜单:可搜索,输入新名字可直接新建(状态列接口不允许新建)。 */
function OptionMenu({
  column,
  selected,
  at,
  t,
  onPick,
  onClose,
}: {
  column: Column;
  selected: readonly string[];
  at: MenuAnchor;
  t: Translate;
  onPick: (next: string[]) => void;
  onClose: () => void;
}): ReactNode {
  const [query, setQuery] = useState("");
  const name = query.trim();
  const multi = column.type === "multi_select";
  const all = [...new Set([...(column.options ?? []), ...selected])];
  const options = all.filter((option) => option.toLowerCase().includes(name.toLowerCase()));
  // 逗号在接口里是分隔符,不能出现在选项名里。
  const creatable = name !== "" && column.type !== "status" && !all.includes(name) && !/[,,]/u.test(name);
  const pick = (option: string): void => {
    if (!multi) {
      onPick(selected.includes(option) ? [] : [option]);
      onClose();
      return;
    }
    setQuery("");
    onPick(selected.includes(option) ? selected.filter((entry) => entry !== option) : [...selected, option]);
  };
  return (
    <MenuPanel className="knowledge-db-options" at={at} label={column.name} onClose={onClose}>
      <input
        className="nb-menu-filter"
        autoFocus
        value={query}
        placeholder={t("knowledgeDbOptionSearch")}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          const target = options[0] ?? (creatable ? name : null);
          if (target) pick(target);
        }}
      />
      <div className="nb-menu-scroll">
        {options.map((option) => (
          <button key={option} type="button" role={multi ? "menuitemcheckbox" : "menuitemradio"} aria-checked={selected.includes(option)} onClick={() => pick(option)}>
            <OptionChip column={column} name={option} />
            {selected.includes(option) ? (
              <span className="nb-menu-key">
                <Icon name="check" size={14} />
              </span>
            ) : null}
          </button>
        ))}
        {creatable ? (
          <button type="button" role="menuitem" onClick={() => pick(name)}>
            <Icon name="plus" size={14} /> {t("knowledgeDbOptionCreate", { name })}
          </button>
        ) : null}
      </div>
    </MenuPanel>
  );
}

/** 输入框里的初始内容;日期区间只编辑开始日期。没改过就不保存,结束日期不会丢。 */
function editableText(column: Column, text: string): string {
  return column.type === "date" ? (text.split(" → ")[0] ?? "") : text;
}

/** 单元格/属性的编辑器:点开就改,回车或失焦保存,Esc 放弃。表格视图和数据库行页面共用。 */
export function PropertyCell({
  column,
  text,
  t,
  placeholder,
  onChange,
}: {
  column: Column;
  text: string;
  t: Translate;
  placeholder?: string | undefined;
  onChange: (value: CellValue, display: string) => void;
}): ReactNode {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<MenuAnchor>({ x: 0, y: 0 });
  const editable = EDITABLE.has(column.type);
  if (column.type === "checkbox") {
    const checked = text === "✓";
    return <input type="checkbox" className="nb-checkbox" aria-label={column.name} checked={checked} onChange={() => onChange(!checked, checked ? "" : "✓")} />;
  }
  const chips = CHIP_TYPES.has(column.type);
  if (editing && !chips) {
    const commit = (): void => {
      setEditing(false);
      if (draft !== editableText(column, text)) onChange(draft, draft);
    };
    return (
      <span className="knowledge-db-editing">
        <input
          autoFocus
          type={column.type === "date" ? "date" : column.type === "number" ? "number" : "text"}
          value={draft}
          aria-label={column.name}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") setEditing(false);
          }}
        />
      </span>
    );
  }
  const begin = (cell: HTMLElement): void => {
    if (!editable) return;
    setAnchor(below(cell));
    setDraft(editableText(column, text));
    setEditing(true);
  };
  const href = text === "" ? null : column.type === "url" ? normalizeUrl(text) : column.type === "email" ? `mailto:${text}` : column.type === "phone_number" ? `tel:${text}` : null;
  // 只放行能安全打开的协议。
  const link = href !== null && /^(https?|mailto|tel):/iu.test(href) ? href : null;
  return (
    <span className="knowledge-db-cell-wrap">
      <span
        className={editable ? "knowledge-db-cell" : "knowledge-db-cell is-readonly"}
        title={editable ? undefined : t("knowledgeDbReadOnlyColumn")}
        role={editable ? "button" : undefined}
        tabIndex={editable ? 0 : undefined}
        onClick={(event) => begin(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          begin(event.currentTarget);
        }}
      >
        {text === "" ? (
          <span className="knowledge-db-empty">{placeholder ?? ""}</span>
        ) : chips ? (
          splitOptions(text).map((part) => <OptionChip key={part} column={column} name={part} />)
        ) : link ? (
          <a className="nb-link" href={link} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()}>
            {text.replace(/^https?:\/\/(www\.)?/iu, "")}
          </a>
        ) : (
          text
        )}
      </span>
      {editing ? (
        <OptionMenu
          column={column}
          selected={splitOptions(text)}
          at={anchor}
          t={t}
          onClose={() => setEditing(false)}
          onPick={(next) => onChange(column.type === "multi_select" ? next : (next[0] ?? null), next.join(", "))}
        />
      ) : null}
    </span>
  );
}

/** 内嵌数据库:表格/看板/画廊/列表/日历视图,搜索、排序、分组,列的增删改,行的增删和单元格编辑。 */
export function DatabaseView({
  database: rawDatabase,
  t,
  untitled,
  onOpen,
  onCell,
  onAddRow,
  onDeleteRow,
  onSchema,
  inline,
}: {
  database: NotionDatabaseView;
  t: Translate;
  untitled: string;
  onOpen: (id: string) => void;
  onCell: (rowId: string, property: string, value: CellValue, display: string) => void;
  onAddRow: (preset?: { property: string; value: CellValue; display: string }) => void;
  onDeleteRow: (rowId: string) => void;
  onSchema: (change: { op: "add"; name: string; type: string } | { op: "rename"; name: string; newName: string } | { op: "delete"; name: string }) => void;
  /** 嵌在页面里显示(Notion 的内嵌数据库):标题小一号,点标题打开整页。 */
  inline?: boolean | undefined;
}): ReactNode {
  // Notion 界面里标题列总在最前面(接口返回的列顺序是乱的)。
  const database = useMemo(
    () => ({
      ...rawDatabase,
      columns: [...rawDatabase.columns.filter((column) => column.type === "title"), ...rawDatabase.columns.filter((column) => column.type !== "title")],
    }),
    [rawDatabase],
  );
  const [view, setViewState] = useState<ViewState>(() => readView(rawDatabase.databaseId));
  const panelId = useId();
  const searchField = useRef<HTMLInputElement>(null);
  const setView = (patch: Partial<ViewState>): void => {
    setViewState((current) => {
      const next = { ...current, ...patch };
      writeView(database.databaseId, next);
      return next;
    });
  };
  const [columnMenu, setColumnMenu] = useState<(MenuAnchor & { name: string }) | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ name: string; type: string } | null>(null);
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const [dragRow, setDragRow] = useState<string | null>(null);
  const clearSearch = (): void => {
    setView({ search: "" });
    searchField.current?.focus();
  };

  const groupable = database.columns.filter((column) => column.type === "select" || column.type === "status");
  const dateColumn = database.columns.find((column) => column.type === "date");
  const groupBy = groupable.find((column) => column.name === view.groupBy) ?? groupable[0] ?? null;
  const activeView = (view.kind === "board" && !groupBy) || (view.kind === "calendar" && !dateColumn) ? "table" : view.kind;

  const rows = useMemo(() => {
    const needle = view.search.trim().toLowerCase();
    let list = database.rows.filter(
      (row) => needle === "" || row.title.toLowerCase().includes(needle) || row.cells.some((cell) => cell.text.toLowerCase().includes(needle)),
    );
    if (view.sort) {
      const column = database.columns.find((candidate) => candidate.name === view.sort?.column);
      if (column) {
        const dir = view.sort.dir === "asc" ? 1 : -1;
        list = [...list].sort((a, b) => {
          const left = cellText(a, column);
          const right = cellText(b, column);
          if (column.type === "number") return (Number(left || Number.NEGATIVE_INFINITY) - Number(right || Number.NEGATIVE_INFINITY)) * dir;
          return left.localeCompare(right, "zh") * dir;
        });
      }
    }
    return list;
  }, [database, view.search, view.sort]);

  const cardProps = database.columns.filter((column) => column.type !== "title").slice(0, 3);
  const card = (row: Row): ReactNode => (
    <button
      type="button"
      key={row.id}
      className={"knowledge-db-card" + (dragRow === row.id ? " is-dragging" : "")}
      draggable={view.kind === "board"}
      onDragStart={(event) => {
        setDragRow(row.id);
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", row.id);
      }}
      onDragEnd={() => setDragRow(null)}
      onClick={() => onOpen(row.id)}
    >
      <span className="knowledge-db-card-title">
        <PageGlyph icon={row.icon} object="page" /> {row.title || untitled}
      </span>
      {cardProps.map((column) => {
        const text = cellText(row, column);
        return text ? (
          <span key={column.name} className="knowledge-db-card-prop">
            {CHIP_TYPES.has(column.type) ? splitOptions(text).map((part) => <OptionChip key={part} column={column} name={part} />) : text}
          </span>
        ) : null;
      })}
    </button>
  );

  const viewLabels: Record<ViewKind, MessageKey> = {
    table: "knowledgeDbViewTable",
    board: "knowledgeDbViewBoard",
    gallery: "knowledgeDbViewGallery",
    list: "knowledgeDbViewList",
    calendar: "knowledgeDbViewCalendar",
  };

  let body: ReactNode;
  if (view.kind === "board" && groupBy) {
    const groups = [...(groupBy.options ?? []), ""];
    body = (
      <div className="knowledge-db-board">
        {groups.map((group) => {
          const members = rows.filter((row) => cellText(row, groupBy) === group);
          return (
            <div
              key={group || "__none"}
              className="knowledge-db-lane"
              onDragOver={(event) => {
                if (dragRow) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                const id = dragRow ?? event.dataTransfer.getData("text/plain");
                setDragRow(null);
                const row = database.rows.find((candidate) => candidate.id === id);
                if (row && cellText(row, groupBy) !== group) onCell(id, groupBy.name, group === "" ? null : group, group);
              }}
            >
              <div className="knowledge-db-lane-head">
                {group === "" ? <span className="knowledge-db-chip">{t("knowledgeDbNoValue")}</span> : <OptionChip column={groupBy} name={group} />}
                <span className="knowledge-db-lane-count">{members.length}</span>
              </div>
              {members.map(card)}
              <button
                type="button"
                className="knowledge-db-add"
                onClick={() => onAddRow(group === "" ? undefined : { property: groupBy.name, value: group, display: group })}
              >
                <Icon name="plus" size={14} /> {t("knowledgeDbAddRow")}
              </button>
            </div>
          );
        })}
      </div>
    );
  } else if (view.kind === "gallery") {
    body = <div className="knowledge-db-gallery">{rows.map(card)}</div>;
  } else if (view.kind === "list") {
    body = (
      <div className="knowledge-db-list">
        {rows.map((row) => (
          <button key={row.id} type="button" className="knowledge-db-list-row" onClick={() => onOpen(row.id)}>
            <span>
              <PageGlyph icon={row.icon} object="page" /> {row.title || untitled}
            </span>
            <span className="knowledge-db-list-props">
              {cardProps.map((column) => cellText(row, column)).filter(Boolean).join(" · ")}
            </span>
          </button>
        ))}
      </div>
    );
  } else if (view.kind === "calendar" && dateColumn) {
    const first = new Date(month.year, month.month, 1);
    const start = new Date(first);
    start.setDate(1 - ((first.getDay() + 6) % 7));
    const days = Array.from({ length: 42 }, (_, index) => {
      const day = new Date(start);
      day.setDate(start.getDate() + index);
      return day;
    });
    const key = (day: Date): string =>
      `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    body = (
      <div className="knowledge-db-calendar">
        <div className="knowledge-db-calendar-head">
          <button type="button" aria-label={t("knowledgePrev")} onClick={() => setMonth(({ year, month: m }) => (m === 0 ? { year: year - 1, month: 11 } : { year, month: m - 1 }))}>
            <Icon name="chevron-left" size={14} />
          </button>
          <span>
            {month.year} / {month.month + 1}
          </span>
          <button type="button" aria-label={t("knowledgeNext")} onClick={() => setMonth(({ year, month: m }) => (m === 11 ? { year: year + 1, month: 0 } : { year, month: m + 1 }))}>
            <Icon name="chevron-right" size={14} />
          </button>
        </div>
        <div className="knowledge-db-calendar-grid">
          {days.map((day) => {
            const date = key(day);
            const members = rows.filter((row) => cellText(row, dateColumn).startsWith(date));
            return (
              <div
                key={date}
                className={"knowledge-db-day" + (day.getMonth() === month.month ? "" : " is-other") + (date === key(new Date()) ? " is-today" : "")}
                onDragOver={(event) => {
                  if (dragRow) event.preventDefault();
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (dragRow) onCell(dragRow, dateColumn.name, date, date);
                  setDragRow(null);
                }}
              >
                <span className="knowledge-db-day-num">{day.getDate()}</span>
                {members.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    className="knowledge-db-event"
                    draggable
                    onDragStart={() => setDragRow(row.id)}
                    onClick={() => onOpen(row.id)}
                  >
                    {row.title || untitled}
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    );
  } else {
    body = (
      <table className="nb-table knowledge-db-table">
        <thead>
          <tr>
            <th />
            {database.columns.map((column) => (
              <th key={column.name} className="knowledge-db-th" aria-sort={view.sort?.column === column.name ? (view.sort.dir === "asc" ? "ascending" : "descending") : undefined}>
                {renaming === column.name ? (
                  <input
                    autoFocus
                    defaultValue={column.name}
                    onBlur={(event) => {
                      setRenaming(null);
                      const next = event.target.value.trim();
                      if (next !== "" && next !== column.name) onSchema({ op: "rename", name: column.name, newName: next });
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Enter") event.currentTarget.blur();
                      if (event.key === "Escape") setRenaming(null);
                    }}
                  />
                ) : (
                  <button type="button" className="knowledge-db-th-button" title={typeLabel(column.type, t)} onClick={(event) => setColumnMenu({ name: column.name, ...below(event.currentTarget) })}>
                    <ColumnIcon type={column.type} />
                    <span>{column.name}</span>
                    {view.sort?.column === column.name ? <Icon name={view.sort.dir === "asc" ? "arrow-up" : "arrow-down"} size={12} /> : null}
                  </button>
                )}
                {columnMenu?.name === column.name ? (
                  <MenuPanel className="knowledge-db-column-menu" at={columnMenu} label={column.name} onClose={() => setColumnMenu(null)}>
                    <div className="nb-menu-note">{typeLabel(column.type, t)}</div>
                    <button type="button" role="menuitem" onClick={() => (setColumnMenu(null), setView({ sort: { column: column.name, dir: "asc" } }))}>
                      <Icon name="arrow-up" size={15} /> {t("knowledgeDbSortAsc")}
                    </button>
                    <button type="button" role="menuitem" onClick={() => (setColumnMenu(null), setView({ sort: { column: column.name, dir: "desc" } }))}>
                      <Icon name="arrow-down" size={15} /> {t("knowledgeDbSortDesc")}
                    </button>
                    {view.sort?.column === column.name ? (
                      <button type="button" role="menuitem" onClick={() => (setColumnMenu(null), setView({ sort: null }))}>
                        <Icon name="x" size={15} /> {t("knowledgeDbSortClear")}
                      </button>
                    ) : null}
                    <div className="nb-menu-sep" role="separator" />
                    <button type="button" role="menuitem" onClick={() => (setColumnMenu(null), setRenaming(column.name))}>
                      <Icon name="pencil" size={15} /> {t("knowledgeRename")}
                    </button>
                    {column.type !== "title" ? (
                      <button type="button" role="menuitem" className="is-danger" onClick={() => (setColumnMenu(null), onSchema({ op: "delete", name: column.name }))}>
                        <Icon name="trash" size={15} /> {t("knowledgeDbDeleteColumn")}
                      </button>
                    ) : null}
                  </MenuPanel>
                ) : null}
              </th>
            ))}
            <th className="knowledge-db-th-add">
              {adding ? (
                <span className="knowledge-db-new-column">
                  <input
                    autoFocus
                    value={adding.name}
                    placeholder={t("knowledgeDbColumnName")}
                    onChange={(event) => setAdding({ ...adding, name: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Escape") setAdding(null);
                      if (event.key === "Enter" && adding.name.trim() !== "") {
                        onSchema({ op: "add", name: adding.name.trim(), type: adding.type });
                        setAdding(null);
                      }
                    }}
                  />
                  <select value={adding.type} onChange={(event) => setAdding({ ...adding, type: event.target.value })}>
                    {NEW_COLUMN_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {typeLabel(type, t)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={adding.name.trim() === ""}
                    onClick={() => {
                      onSchema({ op: "add", name: adding.name.trim(), type: adding.type });
                      setAdding(null);
                    }}
                  >
                    <Icon name="check" size={14} />
                  </button>
                </span>
              ) : (
                <button type="button" className="knowledge-db-add" aria-label={t("knowledgeDbAddColumn")} title={t("knowledgeDbAddColumn")} onClick={() => setAdding({ name: "", type: "rich_text" })}>
                  <Icon name="plus" size={14} />
                </button>
              )}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>
                <button type="button" className="knowledge-db-title" title={t("knowledgeDbOpenRow")} onClick={() => onOpen(row.id)}>
                  <PageGlyph icon={row.icon} object="page" />
                </button>
              </td>
              {database.columns.map((column) => (
                <td key={column.name}>
                  <PropertyCell
                    column={column}
                    text={cellText(row, column)}
                    t={t}
                    placeholder={column.type === "title" ? untitled : undefined}
                    onChange={(value, display) => onCell(row.id, column.name, value, display)}
                  />
                </td>
              ))}
              <td>
                <button type="button" className="knowledge-db-delete" aria-label={t("knowledgeDbDeleteRow")} title={t("knowledgeDbDeleteRow")} onClick={() => onDeleteRow(row.id)}>
                  <Icon name="trash" size={14} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <div className={inline ? "knowledge-db-inline" : "knowledge-page"}>
      {inline ? (
        <button type="button" className="knowledge-db-inline-title" onClick={() => onOpen(database.databaseId)}>
          <PageGlyph icon={null} object="database" /> {database.title || untitled}
        </button>
      ) : (
        <header className="knowledge-page-head">
          <h1>{database.title || untitled}</h1>
        </header>
      )}
      <div className="knowledge-db-toolbar">
        <div
          className="knowledge-db-views"
          role="tablist"
          aria-label={t("knowledgeDbViews")}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
            const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
            const key = event.key === "ArrowLeft" ? "ArrowUp" : event.key === "ArrowRight" ? "ArrowDown" : event.key === "Home" ? "Home" : "End";
            const target = tabs[nextIndex(index, tabs.length, key)];
            target?.focus();
            target?.click();
          }}
        >
          {(Object.keys(viewLabels) as ViewKind[]).map((kind) => {
            const unavailable = (kind === "board" && groupable.length === 0) || (kind === "calendar" && !dateColumn);
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                id={`${panelId}-${kind}`}
                aria-controls={panelId}
                tabIndex={activeView === kind ? 0 : -1}
                aria-selected={activeView === kind}
                className={activeView === kind ? "is-on" : ""}
                disabled={unavailable}
                title={unavailable ? t(kind === "board" ? "knowledgeDbBoardNeedsSelect" : "knowledgeDbCalendarNeedsDate") : undefined}
                onClick={() => setView({ kind })}
              >
                <Icon name={VIEW_ICONS[kind]} size={14} />
                {t(viewLabels[kind])}
              </button>
            );
          })}
        </div>
        <div className="knowledge-db-tools">
          {view.kind === "board" && groupable.length > 1 ? (
            <select value={groupBy?.name ?? ""} onChange={(event) => setView({ groupBy: event.target.value })} aria-label={t("knowledgeDbGroupBy")}>
              {groupable.map((column) => (
                <option key={column.name} value={column.name}>
                  {t("knowledgeDbGroupBy")}:{column.name}
                </option>
              ))}
            </select>
          ) : null}
          <div className="knowledge-search knowledge-db-search">
            <Icon name="search" size={14} />
            <input
              ref={searchField}
              value={view.search}
              aria-label={t("knowledgeDbSearch")}
              placeholder={t("knowledgeDbSearch")}
              onChange={(event) => setView({ search: event.target.value })}
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !view.search || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                event.preventDefault();
                event.stopPropagation();
                clearSearch();
              }}
            />
            {view.search ? (
              <button type="button" aria-label={t("knowledgeClearSearch")} title={t("knowledgeClearSearch")} onClick={clearSearch}>
                <Icon name="x" size={13} />
              </button>
            ) : null}
          </div>
          <button type="button" className="nb-btn primary" onClick={() => onAddRow()}>
            {t("knowledgeDbNew")}
          </button>
        </div>
      </div>
      <div className="knowledge-db" role="tabpanel" id={panelId} aria-labelledby={`${panelId}-${activeView}`}>
        {view.search.trim() && rows.length === 0 ? (
          <div className="knowledge-search-status" role="status">
            {t("knowledgeDbNoMatch")}
            <button type="button" onClick={clearSearch}>{t("knowledgeClearSearch")}</button>
          </div>
        ) : null}
        {body}
        {activeView === "table" || activeView === "list" || activeView === "gallery" ? (
          <button type="button" className="knowledge-db-add" onClick={() => onAddRow()}>
            <Icon name="plus" size={14} /> {t("knowledgeDbAddRow")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 内嵌数据库要用的读写操作(由知识库页面提供)。 */
export interface DatabaseOps {
  load(databaseId: string): Promise<NotionDatabaseView | null>;
  cell(databaseId: string, rowId: string, property: string, value: CellValue): Promise<NotionDatabaseView>;
  addRow(databaseId: string, preset?: { property: string; value: CellValue }): Promise<NotionDatabaseView>;
  deleteRow(databaseId: string, rowId: string): Promise<NotionDatabaseView>;
  schema(databaseId: string, change: Parameters<Parameters<typeof DatabaseView>[0]["onSchema"]>[0]): Promise<NotionDatabaseView>;
  open(id: string): void;
  fail(error: unknown): void;
}

/** 页面里的内嵌数据库:取一次数据,之后的修改都就地更新。 */
export function InlineDatabase({ databaseId, title, ops, t, untitled }: { databaseId: string; title: string; ops: DatabaseOps; t: Translate; untitled: string }): ReactNode {
  const [database, setDatabase] = useState<NotionDatabaseView | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void ops
      .load(databaseId)
      .then((view) => alive && setDatabase(view))
      .catch(() => alive && setDatabase(null));
    return () => {
      alive = false;
    };
    // 只在换数据库时取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [databaseId]);
  if (!database) {
    return (
      <button type="button" className="nb-page-link" data-page-link={databaseId}>
        <PageGlyph icon={null} object="database" />
        <span className="nb-page-link-title">{title || untitled}</span>
      </button>
    );
  }
  const apply = (promise: Promise<NotionDatabaseView>): void => {
    void promise.then(setDatabase).catch((error: unknown) => {
      ops.fail(error);
      void ops.load(databaseId).then(setDatabase).catch(() => undefined);
    });
  };
  return (
    <DatabaseView
      inline
      database={database}
      t={t}
      untitled={untitled}
      onOpen={ops.open}
      onCell={(rowId, property, value, display) => {
        setDatabase({
          ...database,
          rows: database.rows.map((row) =>
            row.id !== rowId
              ? row
              : {
                  ...row,
                  title: database.columns.find((column) => column.name === property)?.type === "title" ? display : row.title,
                  cells: row.cells.map((cell) => (cell.name === property ? { ...cell, text: display } : cell)),
                },
          ),
        });
        apply(ops.cell(databaseId, rowId, property, value));
      }}
      onAddRow={(preset) => apply(ops.addRow(databaseId, preset ? { property: preset.property, value: preset.value } : undefined))}
      onDeleteRow={(rowId) => {
        setDatabase({ ...database, rows: database.rows.filter((row) => row.id !== rowId) });
        apply(ops.deleteRow(databaseId, rowId));
      }}
      onSchema={(change) => apply(ops.schema(databaseId, change))}
    />
  );
}
