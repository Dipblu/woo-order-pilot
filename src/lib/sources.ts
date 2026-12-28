// Gets raw material for the knowledge base: crawls website pages and reads
// local markdown / text files. Network access is injectable (`fetchImpl`) so
// tests run against a local server.
//
// Rules the crawler follows, all of them deliberately conservative:
//   - only the sites named in `sitemaps` and `urls` (same origin), including
//     after redirects: a redirect to another site is refused
//   - robots.txt is honoured unless the config says otherwise
//   - one request at a time with a delay, a timeout and a size cap
//   - a page with almost no text is reported, not ingested: it is usually
//     built with JavaScript, and this crawler does not run JavaScript

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  filterUrls,
  htmlToText,
  isAllowedByRobots,
  markdownToPage,
  normalizeUrl,
  parseSitemap,
  type Page,
  type SourcesConfig,
} from './ingest.js';

export const DEFAULT_USER_AGENT = 'OrderPilotIngest/1.0 (site knowledge indexer)';
export const MIN_PAGE_CHARS = 200;
const MAX_BODY_CHARS = 3_000_000;
const MAX_SITEMAPS = 50;
const MAX_REDIRECTS = 5;

export type Skipped = { target: string; reason: string };
export type CrawlResult = { pages: Page[]; skipped: Skipped[]; sitemapUrlCount: number };

export type CrawlDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
};

type Got = { ok: true; text: string; contentType: string } | { ok: false; reason: string };

export async function crawl(cfg: SourcesConfig, deps: CrawlDeps = {}): Promise<CrawlResult> {
  const doFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = deps.timeoutMs ?? 15000;
  const userAgent = cfg.userAgent ?? DEFAULT_USER_AGENT;
  const skipped: Skipped[] = [];

  const origins = new Set<string>();
  for (const u of [...cfg.sitemaps, ...cfg.urls]) {
    const n = normalizeUrl(u);
    if (n) origins.add(new URL(n).origin);
  }

  /** GET with manual redirects so a redirect off the allowed sites is refused before it is fetched. */
  async function get(start: string, accept: string): Promise<Got> {
    let url = start;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await doFetch(url, {
          headers: { 'user-agent': userAgent, accept },
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location');
          if (!loc) return { ok: false, reason: `HTTP ${res.status} with no Location` };
          const next = normalizeUrl(new URL(loc, url).toString());
          if (!next) return { ok: false, reason: 'redirects to an unusable URL' };
          if (!origins.has(new URL(next).origin)) return { ok: false, reason: 'redirects to another site' };
          url = next;
          continue;
        }
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        const text = await res.text();
        if (text.length > MAX_BODY_CHARS) return { ok: false, reason: 'page is too large' };
        return { ok: true, text, contentType: res.headers.get('content-type') ?? '' };
      }
      return { ok: false, reason: 'too many redirects' };
    } catch (err: any) {
      return { ok: false, reason: err?.name === 'TimeoutError' ? 'timed out' : String(err?.message ?? err) };
    }
  }

  // 1. Sitemaps (an index points at more sitemaps; follow a few levels).
  const sitemapUrls: string[] = [];
  const queue = cfg.sitemaps.map((url) => ({ url, depth: 0 }));
  const seenMaps = new Set<string>();
  let fetchedMaps = 0;
  while (queue.length > 0 && fetchedMaps < MAX_SITEMAPS) {
    const { url, depth } = queue.shift()!;
    const n = normalizeUrl(url);
    if (!n || seenMaps.has(n)) continue;
    seenMaps.add(n);
    if (!origins.has(new URL(n).origin)) {
      skipped.push({ target: n, reason: 'sitemap is on a different site' });
      continue;
    }
    if (/\.gz$/i.test(new URL(n).pathname)) {
      skipped.push({ target: n, reason: 'compressed sitemaps are not supported: list its pages under "urls" or use the uncompressed sitemap' });
      continue;
    }
    fetchedMaps++;
    const r = await get(n, 'application/xml,text/xml,*/*');
    if (!r.ok) {
      skipped.push({ target: n, reason: `sitemap: ${r.reason}` });
      continue;
    }
    const parsed = parseSitemap(r.text);
    sitemapUrls.push(...parsed.urls);
    if (depth < 3) queue.push(...parsed.sitemaps.map((u) => ({ url: u, depth: depth + 1 })));
  }

  // 2. Decide which URLs to fetch. URLs listed by hand skip include/exclude:
  //    naming a page explicitly is a clear request.
  const decided = new Set<string>();
  const kept: string[] = [];
  const take = (decisions: ReturnType<typeof filterUrls>) => {
    for (const d of decisions) {
      if (decided.has(d.url)) continue;
      decided.add(d.url);
      if (d.keep) kept.push(d.url);
      else skipped.push({ target: d.url, reason: d.reason });
    }
  };
  take(filterUrls(cfg.urls, { origins: [...origins], include: [], exclude: [] }));
  take(filterUrls(sitemapUrls, { origins: [...origins], include: cfg.include, exclude: cfg.exclude }));

  const toFetch = kept.slice(0, cfg.maxPages);
  for (const u of kept.slice(cfg.maxPages)) skipped.push({ target: u, reason: `over the maxPages limit (${cfg.maxPages})` });

  // 3. Fetch, extract, de-duplicate.
  const robots = new Map<string, string | null>();
  const pages: Page[] = [];
  const seenText = new Map<string, string>();
  let first = true;
  for (const url of toFetch) {
    const u = new URL(url);
    if (cfg.respectRobots) {
      if (!robots.has(u.origin)) {
        const r = await get(`${u.origin}/robots.txt`, 'text/plain,*/*');
        robots.set(u.origin, r.ok ? r.text : null);
      }
      const txt = robots.get(u.origin);
      if (txt && !isAllowedByRobots(txt, u.pathname + u.search, userAgent)) {
        skipped.push({ target: url, reason: 'disallowed by robots.txt' });
        continue;
      }
    }
    if (!first && cfg.delayMs > 0) await sleep(cfg.delayMs);
    first = false;

    const r = await get(url, 'text/html,application/xhtml+xml');
    if (!r.ok) {
      skipped.push({ target: url, reason: r.reason });
      continue;
    }
    if (!/html/i.test(r.contentType)) {
      skipped.push({ target: url, reason: `not an HTML page (content-type ${r.contentType || 'missing'})` });
      continue;
    }
    const { title, text } = htmlToText(r.text);
    if (text.length < MIN_PAGE_CHARS) {
      skipped.push({ target: url, reason: `almost no text (${text.length} characters): the page may be built with JavaScript, which this crawler does not run` });
      continue;
    }
    const digest = createHash('sha256').update(text).digest('hex');
    const twin = seenText.get(digest);
    if (twin) {
      skipped.push({ target: url, reason: `same content as ${twin}` });
      continue;
    }
    seenText.set(digest, url);
    pages.push({ kind: 'site', locator: url, title: title || url, text });
  }

  return { pages, skipped, sitemapUrlCount: sitemapUrls.length };
}

/** Paths are stored with forward slashes whatever the operating system (Windows gives backslashes). */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Reads .md / .markdown / .txt files under `dir`, in path order. Throws if the folder is missing. */
export async function readLocalFiles(dir: string): Promise<{ pages: Page[]; skipped: Skipped[] }> {
  const root = path.resolve(dir);
  try {
    if (!(await stat(root)).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new Error(`markdownDir "${dir}" does not exist or is not a folder (looked in ${root})`);
  }

  const files: string[] = [];
  async function walk(current: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push(full);
    }
  }
  await walk(root);

  const pages: Page[] = [];
  const skipped: Skipped[] = [];
  for (const full of files.sort()) {
    const rel = toPosixPath(path.relative(root, full));
    if (!/\.(?:md|markdown|txt)$/i.test(rel)) {
      skipped.push({ target: rel, reason: 'not a .md, .markdown or .txt file' });
      continue;
    }
    if ((await stat(full)).size > 1_000_000) {
      skipped.push({ target: rel, reason: 'file is larger than 1 MB' });
      continue;
    }
    const page = markdownToPage(rel, await readFile(full, 'utf8'));
    if (!page.text.trim()) {
      skipped.push({ target: rel, reason: 'file is empty' });
      continue;
    }
    pages.push(page);
  }
  return { pages, skipped };
}
