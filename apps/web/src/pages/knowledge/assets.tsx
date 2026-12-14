import { createContext, useCallback, useContext, useEffect, useState, type ImgHTMLAttributes, type ReactNode } from "react";

import { signedUrlExpired } from "@you-brain/core/notion/signed-url.js";

export type AssetTarget = { blockId: string } | { coverOf: string };

/** 附件能力,由知识库页面提供。 */
export interface AssetAccess {
  /** 向 daemon 要一个当前可用的链接。 */
  fresh(target: AssetTarget): Promise<string>;
  /** 点图片看大图。 */
  view(image: HTMLImageElement): void;
}

export const AssetContext = createContext<AssetAccess>({
  fresh: () => Promise.reject(new Error("no asset access")),
  view: () => undefined,
});

/** 刚上传、Notion 还没返回正式链接的文件:先用本机内容显示。 */
const previews = new Map<string, string>();

export function rememberPreview(uploadId: string, file: File): void {
  previews.set(uploadId, URL.createObjectURL(file));
}

/** 已经换到的新链接,切页、重挂载时不用再问一次。 */
const refreshed = new Map<string, string>();

/**
 * Notion 托管文件的链接约 1 小时过期:没过期直接用,过期的先换新;
 * 加载失败再换一次,还不行就算打不开(failed)。
 */
export function useAssetUrl(
  target: AssetTarget,
  stored: string,
  hosted: boolean,
  uploadId?: string | undefined,
): { url: string | null; failed: boolean; onError: () => void } {
  const { fresh } = useContext(AssetContext);
  const key = "blockId" in target ? `block:${target.blockId}` : `cover:${target.coverOf}`;
  const initial = (): string | null => {
    if (stored === "") return uploadId === undefined ? null : (previews.get(uploadId) ?? null);
    if (!hosted || !signedUrlExpired(stored)) return stored;
    const known = refreshed.get(key);
    return known && !signedUrlExpired(known) ? known : null;
  };
  const [state, setState] = useState<{ stored: string; url: string | null; tries: number; failed: boolean }>(() => ({ stored, url: initial(), tries: 0, failed: false }));
  const current = state.stored === stored ? state : { stored, url: initial(), tries: 0, failed: false };

  const renew = useCallback((): void => {
    fresh("blockId" in target ? { blockId: target.blockId } : { coverOf: target.coverOf })
      .then((url) => {
        refreshed.set(key, url);
        setState({ stored, url, tries: 1, failed: false });
      })
      .catch(() => setState({ stored, url: null, tries: 1, failed: true }));
    // target 由 key 唯一确定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh, key, stored]);

  const needed = hosted && stored !== "" && current.url === null && !current.failed;
  useEffect(() => {
    if (needed) renew();
  }, [needed, renew]);

  const onError = (): void => {
    if (hosted && current.tries === 0) renew();
    else setState({ ...current, failed: true });
  };
  return { url: current.url, failed: current.failed, onError };
}

/** 图片:加载前占位、加载后淡入,点开看大图。 */
export function ZoomableImage({ onLoad, ...rest }: ImgHTMLAttributes<HTMLImageElement>): ReactNode {
  const { view } = useContext(AssetContext);
  const [loaded, setLoaded] = useState(false);
  return (
    <img
      {...rest}
      className="nb-image"
      data-loaded={loaded ? "true" : "false"}
      loading="lazy"
      onLoad={(event) => {
        setLoaded(true);
        onLoad?.(event);
      }}
      onClick={(event) => view(event.currentTarget)}
    />
  );
}
