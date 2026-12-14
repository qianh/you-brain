import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import type { MessageKey } from "../../i18n/messages.js";
import { cachedDiagram, renderDiagram, type DiagramImage } from "../../lib/mermaid.js";
import { ZoomableImage } from "./assets.js";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

const themeStore = {
  subscribe(listener: () => void): () => void {
    const observer = new MutationObserver(listener);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  },
  get: (): string => document.documentElement.dataset.theme ?? "",
};

/** 正在改源码时,停顿一下再重画。 */
const REDRAW_DELAY = 300;

export interface DiagramState {
  /** 最近一次画成功的图;源码改到一半出错时先留着它。 */
  image: DiagramImage | null;
  /** 当前源码画不出来的原因。 */
  error: string | null;
}

/** 把 mermaid 源码画成图,跟随主题重画;source 为 null 时不画。 */
export function useDiagram(source: string | null): DiagramState {
  const theme = useSyncExternalStore(themeStore.subscribe, themeStore.get);
  const [state, setState] = useState<DiagramState>(() => ({ image: source === null ? null : cachedDiagram(source, theme), error: null }));
  const drawn = state.image !== null || state.error !== null;
  useEffect(() => {
    if (source === null || source.trim() === "") {
      setState({ image: null, error: null });
      return;
    }
    const known = cachedDiagram(source, theme);
    if (known) {
      setState({ image: known, error: null });
      return;
    }
    let alive = true;
    const timer = setTimeout(
      () => {
        renderDiagram(source, theme).then(
          (image) => alive && setState({ image, error: null }),
          (error: unknown) => alive && setState((current) => ({ ...current, error: (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "" })),
        );
      },
      drawn ? REDRAW_DELAY : 0,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // drawn 只决定这一次要不要等,不该引起重画。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, theme]);
  return state;
}

export function DiagramView({ state, caption, t }: { state: DiagramState; caption: string; t: Translate }): ReactNode {
  const { image, error } = state;
  return (
    <div className="nb-diagram" data-stale={error !== null ? "true" : "false"}>
      {image ? (
        <ZoomableImage src={image.src} width={image.width} height={image.height} alt={caption || t("knowledgeDiagram")} />
      ) : error === null ? (
        <span className="nb-spinner" role="status" aria-label={t("knowledgeDiagramLoading")} />
      ) : null}
      {error !== null ? (
        <p className="nb-diagram-error" role="status">
          {t("knowledgeDiagramError")}
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}
