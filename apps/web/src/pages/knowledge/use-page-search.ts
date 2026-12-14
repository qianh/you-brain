import { useEffect, useState } from "react";

import type { NotionSearchHitView } from "@you-brain/core/http/types.js";

export type PageSearch = (query: string) => Promise<NotionSearchHitView[]>;

interface SearchResult {
  query: string;
  hits: NotionSearchHitView[];
  failed: boolean;
}

export function usePageSearch(input: string, search: PageSearch, delay: number) {
  const query = input.trim();
  const [result, setResult] = useState<SearchResult | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setResult(null);
    if (!query) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void search(query)
        .then((hits) => {
          if (!cancelled) setResult({ query, hits, failed: false });
        })
        .catch(() => {
          if (!cancelled) setResult({ query, hits: [], failed: true });
        });
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [attempt, delay, query, search]);

  const current = result?.query === query ? result : null;
  return {
    hits: current?.hits,
    pending: Boolean(query && !current),
    failed: current?.failed ?? false,
    retry: () => setAttempt((value) => value + 1),
  };
}
