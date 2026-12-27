import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

import { nextIndex, typeaheadIndex } from "../lib/list-nav.js";
import { Icon } from "./icons.js";
import { Popover } from "./popover.js";

export interface SelectOption {
  value: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  group?: string;
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode };
    return textOf(props.children);
  }
  return "";
}

export function optionsFromChildren(children: ReactNode): SelectOption[] {
  const options: SelectOption[] = [];
  const visit = (nodes: ReactNode, group?: string): void => {
    Children.forEach(nodes, (child) => {
      if (!isValidElement(child)) return;
      const props = child.props as { value?: string | number; label?: string; children?: ReactNode; disabled?: boolean };
      if (child.type === "optgroup") {
        visit(props.children, String(props.label ?? ""));
        return;
      }
      if (child.type === "option") {
        options.push({
          value: props.value === undefined ? textOf(props.children) : String(props.value),
          label: textOf(props.children),
          disabled: Boolean(props.disabled),
          ...(group ? { group } : {}),
        });
      }
    });
  };
  visit(children);
  return options;
}

export function Select({
  label,
  value,
  defaultValue,
  onChange,
  options,
  children,
  placeholder,
  disabled = false,
  searchable,
  collapsibleGroups = false,
  name,
  error,
  defaultOpen = false,
}: {
  label: string;
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  options?: readonly SelectOption[];
  children?: ReactNode;
  placeholder?: string;
  disabled?: boolean;
  searchable?: boolean;
  /** Group headers become clickable accordions; when opened, only the selected option's group expands by default. */
  collapsibleGroups?: boolean;
  name?: string;
  error?: string;
  /** Opens the list on mount. Used by the design gallery. */
  defaultOpen?: boolean;
}) {
  const listId = useId();
  const resolved = useMemo(() => options ?? optionsFromChildren(children), [options, children]);
  const [inner, setInner] = useState(defaultValue ?? "");
  const current = value !== undefined ? value : inner;
  const selected = resolved.find((option) => option.value === current);
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [buffer, setBuffer] = useState("");
  const bufferAt = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const showSearch = searchable === true || resolved.length > 8;
  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      needle === ""
        ? resolved
        : resolved.filter(
            (option) =>
              option.label.toLocaleLowerCase().includes(needle) ||
              (option.group?.toLocaleLowerCase().includes(needle) ?? false),
          ),
    [needle, resolved],
  );

  // Organize into ungrouped top items + grouped buckets (preserving original order).
  const sections = useMemo(() => {
    const ungrouped: SelectOption[] = [];
    const groups: Array<{ name: string; items: SelectOption[] }> = [];
    const byName = new Map<string, SelectOption[]>();
    for (const opt of visible) {
      if (!opt.group) {
        ungrouped.push(opt);
      } else {
        let list = byName.get(opt.group);
        if (!list) {
          list = [];
          byName.set(opt.group, list);
          groups.push({ name: opt.group, items: list });
        }
        list.push(opt);
      }
    }
    return { ungrouped, groups };
  }, [visible]);

  const renderedOptions = useMemo(() => {
    if (!collapsibleGroups || needle !== "") return visible;
    const list: SelectOption[] = [...sections.ungrouped];
    for (const g of sections.groups) {
      if (openGroups.has(g.name)) list.push(...g.items);
    }
    return list;
  }, [collapsibleGroups, needle, visible, sections, openGroups]);

  useEffect(() => {
    if (!open) return;
    if (collapsibleGroups) {
      const selectedGroup = resolved.find((o) => o.value === current)?.group;
      setOpenGroups(selectedGroup ? new Set([selectedGroup]) : new Set());
    }
    setActive(0);
    if (showSearch) searchRef.current?.focus();
  }, [open, showSearch, collapsibleGroups, current, resolved]);

  const toggleGroup = (name: string): void => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const commit = (next: string): void => {
    if (value === undefined) setInner(next);
    onChange?.(next);
    setOpen(false);
    setQuery("");
  };

  const onListKey = (event: ReactKeyboardEvent): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActive((index) =>
        nextIndex(index, renderedOptions.length, event.key as "ArrowDown" | "ArrowUp" | "Home" | "End"),
      );
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = renderedOptions[active];
      if (option && !option.disabled) commit(option.value);
      return;
    }
    if (showSearch) return;
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const now = Date.now();
      const next = now - bufferAt.current < 600 ? buffer + event.key : event.key;
      bufferAt.current = now;
      setBuffer(next);
      const found = typeaheadIndex(renderedOptions.map((option) => option.label), next, active + 1);
      if (found >= 0) setActive(found);
    }
  };

  let lastGroup = "";
  return (
    <span className="select">
      {name ? (
        <select name={name} value={current} hidden aria-hidden="true" tabIndex={-1} onChange={() => undefined}>
          {resolved.map((option) => (
            <option key={`${option.group ?? ""}-${option.value}`} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : null}
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        label={label}
        matchWidth
        trigger={
          <button
            type="button"
            className="select-trigger"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={listId}
            aria-label={label}
            disabled={disabled}
            {...(error ? { "aria-invalid": true as const } : {})}
            onClick={() => setOpen((state) => !state)}
          >
            <span className="select-value">
              {selected?.icon}
              {selected?.label || placeholder || label}
            </span>
            <Icon name="chevron-down" />
          </button>
        }
      >
        <div className="select-pop">
          {showSearch ? (
            <div className="select-search">
              <input
                ref={searchRef}
                className="field-control"
                value={query}
                placeholder={label}
                aria-label={label}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onListKey}
              />
            </div>
          ) : null}
          <div id={listId} role="listbox" aria-label={label} className="select-list" tabIndex={showSearch ? -1 : 0} onKeyDown={onListKey}>
            {visible.length === 0 ? <div className="select-empty">—</div> : null}
            {collapsibleGroups ? (
              <>
                {sections.ungrouped.map((option) => {
                  const idx = renderedOptions.indexOf(option);
                  const chosen = option.value === current;
                  return (
                    <button
                      key={`__ungrouped__-${option.value}`}
                      type="button"
                      role="option"
                      aria-selected={chosen}
                      disabled={option.disabled}
                      className={["select-option", idx === active ? "is-active" : ""].filter(Boolean).join(" ")}
                      onMouseEnter={() => { if (idx >= 0) setActive(idx); }}
                      onClick={() => { if (!option.disabled) commit(option.value); }}
                    >
                      <span className="check-slot">{chosen ? <Icon name="check" /> : null}</span>
                      {option.icon}
                      <span>{option.label}</span>
                    </button>
                  );
                })}
                {sections.groups.map((group) => {
                  const isOpen = needle !== "" || openGroups.has(group.name);
                  const hasSelected = group.items.some((item) => item.value === current);
                  return (
                    <div key={group.name} className="select-group-block">
                      <button
                        type="button"
                        className={["select-group-toggle", hasSelected ? "has-selected" : ""].filter(Boolean).join(" ")}
                        aria-expanded={isOpen}
                        onClick={() => toggleGroup(group.name)}
                      >
                        <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
                        <span className="select-group-name">{group.name}</span>
                        <span className="select-group-count">{group.items.length}</span>
                      </button>
                      {isOpen
                        ? group.items.map((option) => {
                            const idx = renderedOptions.indexOf(option);
                            const chosen = option.value === current;
                            return (
                              <button
                                key={`${group.name}-${option.value}`}
                                type="button"
                                role="option"
                                aria-selected={chosen}
                                disabled={option.disabled}
                                className={["select-option select-option-indented", idx === active ? "is-active" : ""].filter(Boolean).join(" ")}
                                onMouseEnter={() => { if (idx >= 0) setActive(idx); }}
                                onClick={() => { if (!option.disabled) commit(option.value); }}
                              >
                                <span className="check-slot">{chosen ? <Icon name="check" /> : null}</span>
                                {option.icon}
                                <span>{option.label}</span>
                              </button>
                            );
                          })
                        : null}
                    </div>
                  );
                })}
              </>
            ) : (
              visible.map((option, index) => {
                const header = option.group && option.group !== lastGroup ? option.group : null;
                if (option.group) lastGroup = option.group;
                const chosen = option.value === current;
                return (
                  <div key={`${option.group ?? ""}-${option.value}`}>
                    {header ? <div className="select-group">{header}</div> : null}
                    <button
                      type="button"
                      role="option"
                      aria-selected={chosen}
                      disabled={option.disabled}
                      className={["select-option", index === active ? "is-active" : ""].filter(Boolean).join(" ")}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => {
                        if (!option.disabled) commit(option.value);
                      }}
                    >
                      <span className="check-slot">{chosen ? <Icon name="check" /> : null}</span>
                      {option.icon}
                      <span>{option.label}</span>
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Popover>
      {error ? <small className="field-error">{error}</small> : null}
    </span>
  );
}
