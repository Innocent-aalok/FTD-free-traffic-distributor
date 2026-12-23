"use client";

import MiniSearch, { type AsPlainObject, type Options, type SearchOptions } from "minisearch";
import { useEffect, useMemo, useState } from "react";

/**
 * Zero-cost instant search: fetches a small static `search-index.json`
 * (generated from content/ at build time and cached at the edge) and searches
 * it entirely in the browser with MiniSearch. No database CPU, no egress.
 */
interface SearchDoc {
  id: string;
  title: string;
  text: string;
  path: string;
}

/** Index shape (built by scripts/build-search-index.mjs). */
const INDEX_OPTIONS: Options<SearchDoc> = {
  fields: ["title", "text"],
  storeFields: ["title", "path", "text"],
};

/** Query-time tuning. */
const SEARCH_OPTIONS: SearchOptions = {
  prefix: true,
  fuzzy: 0.2,
  boost: { title: 2 },
};

export function InstantSearch() {
  const [index, setIndex] = useState<MiniSearch<SearchDoc> | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/search-index.json")
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<AsPlainObject>;
      })
      .then((serialized) => {
        if (!cancelled) setIndex(MiniSearch.loadJS<SearchDoc>(serialized, INDEX_OPTIONS));
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "index unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const results = useMemo(() => {
    if (!index || query.trim().length < 2) return [];
    return index.search(query, SEARCH_OPTIONS).slice(0, 8);
  }, [index, query]);

  return (
    <div className="rounded-xl border border-zinc-200 p-4">
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search the docs…"
        className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm outline-none focus:border-zinc-500"
      />
      {error && <p className="mt-2 text-sm text-red-600">Search index unavailable: {error}</p>}
      {!error && results.length > 0 && (
        <ul className="mt-3 space-y-2">
          {results.map((hit) => (
            <li key={hit.id} className="text-sm">
              <span className="font-medium">{hit.title}</span>
              <span className="ml-2 text-xs text-zinc-400">{hit.path}</span>
              <p className="line-clamp-2 text-zinc-600">{hit.text}</p>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-zinc-500">
        Static index fetched from the edge cache - searching costs nothing (no DB queries, no egress).
      </p>
    </div>
  );
}
