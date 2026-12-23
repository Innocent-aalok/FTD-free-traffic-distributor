#!/usr/bin/env node
// Builds public/search-index.json from content/*.md - a tiny static index the
// browser downloads once (edge-cached) and searches client-side with MiniSearch.
// Zero database CPU, zero egress.
//
//   node scripts/build-search-index.mjs
import { readdirSync, readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import MiniSearch from "minisearch";

const CONTENT_DIR = join(process.cwd(), "content");
const OUT = join(process.cwd(), "public", "search-index.json");

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

function collectFiles(dir, files = []) {
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, files);
    else if (/\.(md|mdx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

const documents = [];
for (const file of collectFiles(CONTENT_DIR)) {
  const raw = readFileSync(file, "utf8");
  const relative = file.slice(CONTENT_DIR.length + 1).replace(/\.mdx?$/, "");
  // one document per ## heading (or the whole file when it has none)
  const sections = raw.split(/^## /m);
  const chunks = sections.length > 1 ? sections.slice(1).map((s) => `## ${s}`) : [raw];
  for (const chunk of chunks) {
    const titleMatch = chunk.match(/^## (.+)$/m) ?? raw.match(/^# (.+)$/m) ?? [null, relative];
    const title = titleMatch ? titleMatch[1] : relative;
    const text = chunk.replace(/^## .+$/m, "").replace(/[#*`>\[\]()-]/g, " ").replace(/\s+/g, " ").trim();
    if (text.length < 8) continue;
    documents.push({
      id: `${relative}#${slugify(title)}`,
      title: title.trim(),
      path: `/${relative}`,
      text: text.slice(0, 500),
    });
  }
}

mkdirSync(join(process.cwd(), "public"), { recursive: true });
// persist the serialized MiniSearch index: the browser hydrates it with
// MiniSearch.loadJS in one step (no re-indexing of every document there)
const index = new MiniSearch({
  fields: ["title", "text"],
  storeFields: ["title", "path", "text"],
});
index.addAll(documents);
const serialized = index.toJSON();
writeFileSync(OUT, JSON.stringify(serialized));
console.log(`search index: ${documents.length} documents -> public/search-index.json (${Math.round(JSON.stringify(serialized).length / 1024)} KB)`);
