// Alma hdc_split.go / chatview_split.go, MIT © 2025–2026 yetone.
// The routed cell is "". The other leaves are task IDs. Render leaves as
// siblings so resizing and re-grouping never remounts a live conversation.
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useDaemon } from "../daemon-context.js";

type Edge = "left" | "right" | "top" | "bottom";
type Branch = { horizontal: boolean; ratio: number; first: Tree; second: Tree };
type Tree = string | Branch;
const minPane = 280 * 0.8125;
const dragType = "application/x-ubrain-conversation";
const maxPanes = 16;

export function paneIds(tree: Tree): string[] {
  return typeof tree === "string" ? [tree] : [...paneIds(tree.first), ...paneIds(tree.second)];
}

export function readPanes(raw: string, anchor: string): Tree {
  try {
    const tree: Tree = JSON.parse(raw);
    const ids = new Set<string>();
    function valid(node: Tree, depth: number): boolean {
      if (typeof node === "string") {
        if (node === anchor || ids.has(node) || !/^[A-Za-z0-9_-]{0,128}$/.test(node)) return false;
        ids.add(node);
        return ids.size <= maxPanes;
      }
      return depth < maxPanes && !!node && typeof node.horizontal === "boolean" && typeof node.ratio === "number" &&
        node.ratio > 0 && node.ratio < 1 && valid(node.first, depth + 1) && valid(node.second, depth + 1);
    }
    if (valid(tree, 0) && ids.has("")) return tree;
  } catch { /* Missing or old layout. */ }
  return "";
}

function replace(tree: Tree, target: Tree, value: Tree): Tree {
  if (tree === target) return value;
  return typeof tree === "string" ? tree : { ...tree, first: replace(tree.first, target, value), second: replace(tree.second, target, value) };
}

function remove(tree: Tree, id: string): Tree {
  if (!id || typeof tree === "string") return tree;
  if (tree.first === id) return tree.second;
  if (tree.second === id) return tree.first;
  return { ...tree, first: remove(tree.first, id), second: remove(tree.second, id) };
}

export function insertPane(tree: Tree, target: string, id: string, edge: Edge) {
  if (!id || target === id || !paneIds(tree).includes(target)) return tree;
  const rest = remove(tree, id);
  if (paneIds(rest).length >= maxPanes) return tree;
  const before = edge === "top" || edge === "left";
  return replace(rest, target, {
    horizontal: edge === "right" || edge === "left", ratio: .5,
    first: before ? id : target, second: before ? target : id,
  });
}

type Rect = { x: number; y: number; w: number; h: number };
function layout(tree: Tree) {
  const cells: Array<Rect & { id: string }> = [];
  const bars: Array<Rect & { branch: Branch }> = [];
  function visit(node: Tree, x: number, y: number, w: number, h: number) {
    if (typeof node === "string") { cells.push({ id: node, x, y, w, h }); return; }
    const { horizontal, ratio } = node;
    const dx = horizontal ? w * ratio : 0, dy = horizontal ? 0 : h * ratio;
    bars.push({ x, y, w, h, branch: node });
    visit(node.first, x, y, dx || w, dy || h);
    visit(node.second, x + dx, y + dy, w - dx, h - dy);
  }
  visit(tree, 0, 0, 1, 1);
  return { cells, bars };
}

export function dropEdge(x: number, y: number): Edge | undefined {
  const min = Math.min(x, 1 - x, y, 1 - y);
  if (min > .3) return undefined;
  return min === x ? "left" : min === y ? "top" : min === 1 - x ? "right" : "bottom";
}

export function routedHere(main: Element, target: Element) {
  const cell = main.closest(".ms-cell");
  if (!cell || !cell.closest(".ms-panes[data-split=true]")) return true;
  const direct = target.closest(".ms-cell");
  if (direct) return direct === cell;
  return cell.hasAttribute("data-focused") || (!cell.parentElement?.querySelector("[data-focused]") && cell.getAttribute("data-pane") === "");
}

export function useMissionSplit(anchor: string, disabled: boolean) {
  const { status } = useDaemon();
  const root = useRef<HTMLDivElement>(null);
  const source = useRef("");
  const [tick, refresh] = useState(0);
  const [locked, lock] = useState<Set<string>>(new Set());
  const key = (id: string) => "you-brain.missions.split:" + JSON.stringify([status?.deviceId, status?.drive?.accountEmail, id]);
  const storage = key(anchor);
  const memory = useRef(new Map<string, Tree>());
  // A follow-up gets a new task ID. Keep in-flight replies attached to
  // this layout even when the routed conversation finishes first.
  const moved = useRef(new Map<string, string>());
  const tree = useMemo(() => {
    if (disabled || !anchor) return "";
    const cached = memory.current.get(storage);
    if (cached !== undefined) return cached;
    try { return readPanes(localStorage.getItem(storage) ?? '""', anchor); } catch { return ""; }
  }, [disabled, anchor, storage, tick]);
  const { cells, bars } = layout(tree);
  function save(next: Tree, at = storage) {
    memory.current.set(at, next);
    if (next) moved.current.delete(at);
    try { if (next) localStorage.setItem(at, JSON.stringify(next)); else localStorage.removeItem(at); } catch { /* Private mode. */ }
    refresh(n => n + 1);
  }
  function get(id: string) {
    return Array.from(root.current?.children ?? []).find((el): el is HTMLElement => el instanceof HTMLElement && el.dataset.pane === id);
  }
  function focus(id: string) {
    const cell = id && get(id === anchor ? "" : id);
    if (!cell) return false;
    (cell.querySelector<HTMLElement>(".ms-field textarea:enabled") ?? cell).focus({ preventScroll: true });
    cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  }
  function fits(at: string, edge: Edge) {
    const el = get(at);
    return !!el && (edge === "right" || edge === "left" ? el.clientWidth : el.clientHeight) >= 2 * minPane;
  }
  function open(id: string, edge: Edge, at = "") {
    if (!anchor || disabled || id === anchor || !fits(at, edge)) return;
    save(insertPane(tree, at, id, edge));
  }
  return {
    root, cells, bars, open, focus, fits, source,
    has: (id: string) => cells.some(c => c.id === id),
    busy: locked.size > 0,
    setBusy(id: string, on: boolean) {
      lock(prev => { const next = new Set(prev); if (on) next.add(id); else next.delete(id); return next; });
    },
    close(id: string) { if (!locked.has(id)) save(remove(tree, id)); },
    change(id: string, next: string) {
      if (!next || focus(next)) return;
      const at = id === anchor ? storage : moved.current.get(storage) ?? storage;
      const current = memory.current.get(at) ?? tree;
      if (id === anchor) {
        if (!current) return;
        const dest = key(next);
        for (const [origin, to] of moved.current) if (to === storage) moved.current.set(origin, dest);
        moved.current.set(storage, dest);
        save("", storage);
        save(current, dest);
      } else if (!paneIds(current).includes(next)) save(replace(current, id, next), at);
    },
    resize(branch: Branch, ratio: number) { save(replace(tree, branch, { ...branch, ratio })); },
    drag(e: React.DragEvent, id: string) {
      source.current = id;
      e.dataTransfer.setData(dragType, id);
      e.dataTransfer.effectAllowed = "move";
    },
  };
}

export type MissionSplit = ReturnType<typeof useMissionSplit>;

const pct = (n: number) => n * 100 + "%";
export function MissionPanes({ split, children }: { split: MissionSplit; children: (id: string) => ReactNode }) {
  const { language } = useDaemon();
  const [drop, highlight] = useState<{ id: string; edge: Edge }>();
  const active = (el: HTMLElement) => {
    el.parentElement?.querySelector("[data-focused]")?.removeAttribute("data-focused");
    el.setAttribute("data-focused", "");
  };
  return <div className="ms-panes" ref={split.root} data-split={split.cells.length > 1}>
    {split.cells.map(({ id, x, y, w, h }) => <div key={id} tabIndex={-1} className="ms-cell" data-pane={id}
      style={{ left: pct(x), top: pct(y), width: pct(w), height: pct(h) }}
      onFocusCapture={e => active(e.currentTarget)} onPointerDownCapture={e => active(e.currentTarget)}
      onDragOver={e => {
        if (!split.source.current || split.source.current === id || !e.dataTransfer.types.includes(dragType)) return;
        const box = e.currentTarget.getBoundingClientRect();
        const edge = dropEdge((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height);
        if (!edge || !split.fits(id, edge)) { highlight(undefined); return; }
        e.preventDefault(); e.dataTransfer.dropEffect = "move";
        if (drop?.id !== id || drop.edge !== edge) highlight({ id, edge });
      }}
      onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) highlight(undefined); }}
      onDrop={e => {
        if (drop?.id !== id || !split.source.current || e.dataTransfer.getData(dragType) !== split.source.current) return;
        e.preventDefault();
        split.open(split.source.current, drop.edge, id);
        split.source.current = "";
        highlight(undefined);
      }}>
      {children(id)}
      {drop?.id === id && <div className="ms-drop" data-edge={drop.edge}/>}
    </div>)}
    {split.bars.map(({ branch, x, y, w, h }, i) => {
      const { horizontal, ratio } = branch;
      function move(delta: number, absolute = false) {
        const rect = split.root.current!.getBoundingClientRect();
        const size = horizontal ? w * rect.width : h * rect.height;
        const min = Math.min(.5, minPane / size);
        const origin = horizontal ? rect.left + x * rect.width : rect.top + y * rect.height;
        const value = absolute ? (delta - origin) / size : ratio + delta / size;
        split.resize(branch, Math.max(min, Math.min(1 - min, value)));
      }
      return <div key={"divider:" + i} role="separator" className="ms-divider" tabIndex={0}
        aria-label={language === "en" ? "Resize split" : "调整分栏"} aria-valuenow={Math.round(ratio * 100)}
        aria-orientation={horizontal ? "vertical" : "horizontal"}
        style={horizontal ? { left: pct(x + w * ratio), top: pct(y), height: pct(h) } : { top: pct(y + h * ratio), left: pct(x), width: pct(w) }}
        onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) move(horizontal ? e.clientX : e.clientY, true); }}
        onDoubleClick={() => split.resize(branch, .5)}
        onKeyDown={e => {
          const before = e.key === (horizontal ? "ArrowLeft" : "ArrowUp");
          if (before || e.key === (horizontal ? "ArrowRight" : "ArrowDown")) { e.preventDefault(); move(before ? -12 : 12); }
        }}/>;
    })}
  </div>;
}
