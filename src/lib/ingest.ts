// Pure building blocks for the generic knowledge ingest (no network, no DB).
//
// Pipeline: pages and files -> text -> chunks -> documents -> change plan.
//   htmlToText / markdownToPage   turn one source into { title, text }
//   chunkText                     split text into retrieval-sized pieces
//   buildDocuments                chunks -> rows shaped for the `documents` table
//   planSync                      compare with what is already stored, so a
//                                 re-run only embeds what changed
// Network code lives in sources.ts, database code in scripts/ingest-site.ts,
// so everything here can be tested offline.
//
// HTML is handled with regular expressions, not a parser, to keep the repo
// dependency-free. That is good enough for text extraction from ordinary
// server-rendered pages. It is NOT a general HTML parser; see docs/TEMPLATE.md.

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Options and types
// ---------------------------------------------------------------------------

export type ChunkOptions = { maxChars: number; overlapChars: number; minChars: number };
export const DEFAULT_CHUNK: ChunkOptions = { maxChars: 1200, overlapChars: 150, minChars: 40 };

export type SourcesConfig = {
  /** Sitemap URLs (urlset or sitemapindex). */
  sitemaps: string[];
  /** Individual page URLs. */
  urls: string[];
  /** Keep only paths starting with one of these (empty = keep all). `*` is a wildcard. */
  include: string[];
  /** Drop paths starting with one of these. `*` is a wildcard. */
  exclude: string[];
  /** Folder of .md / .txt files, relative to where the command is run. */
  markdownDir?: string;
  maxPages: number;
  delayMs: number;
  respectRobots: boolean;
  userAgent?: string;
  chunk?: Partial<ChunkOptions>;
};

export type SourceKind = 'site' | 'file';

export type Page = { kind: SourceKind; locator: string; title: string; text: string };

export type Chunk = { heading: string; text: string };

export type Doc = {
  content: string;
  metadata: {
    source: SourceKind;
    locator: string;
    url?: string;
    path?: string;
    title: string;
    heading: string;
    chunk_index: number;
    chunk_count: number;
    hash: string;
  };
};

// ---------------------------------------------------------------------------
// HTML -> text
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D',
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122', bull: '\u2022', middot: '\u00B7',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      try {
        return String.fromCodePoint(code).replace('\u00A0', ' ');
      } catch {
        return '';
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** Remove whole elements (tag, contents, closing tag), repeating for nested ones. */
function stripElements(html: string, tags: string[]): string {
  let out = html;
  for (const tag of tags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    for (let i = 0; i < 6; i++) {
      const next = out.replace(re, ' ');
      if (next === out) break;
      out = next;
    }
  }
  return out;
}

const attr = (tagHtml: string, name: string): string | null => {
  const m = tagHtml.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return m ? (m[1] ?? m[2] ?? '') : null;
};

function extractTitle(html: string): string {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    if (attr(m[0], 'property')?.toLowerCase() === 'og:title') {
      const c = attr(m[0], 'content');
      if (c && c.trim()) return cleanInline(c);
    }
  }
  const t = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (t && cleanInline(t[1])) return cleanInline(t[1]);
  const h = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i);
  if (h && cleanInline(h[1])) return cleanInline(h[1]);
  return '';
}

function cleanInline(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * Pick the part of the page that is the content. <main> wins, then <article>s,
 * then <body>. Returns whether it fell back to the body, because then the site
 * header and navigation are still inside it and must be removed.
 */
function pickContainer(html: string): { html: string; isBody: boolean } {
  const lower = html.toLowerCase();
  const mainStart = lower.indexOf('<main');
  const mainEnd = lower.lastIndexOf('</main');
  if (mainStart !== -1 && mainEnd > mainStart) return { html: html.slice(mainStart, mainEnd), isBody: false };
  const artStart = lower.indexOf('<article');
  const artEnd = lower.lastIndexOf('</article');
  if (artStart !== -1 && artEnd > artStart) return { html: html.slice(artStart, artEnd), isBody: false };
  const bodyStart = lower.indexOf('<body');
  if (bodyStart !== -1) {
    const bodyEnd = lower.lastIndexOf('</body');
    return { html: html.slice(bodyStart, bodyEnd > bodyStart ? bodyEnd : undefined), isBody: true };
  }
  return { html, isBody: true };
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = extractTitle(html);

  // Things that never carry readable content.
  let h = html.replace(/<!--[\s\S]*?-->/g, ' ');
  h = stripElements(h, ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'select', 'button', 'head', 'title']);

  const { html: container, isBody } = pickContainer(h);
  let t = stripElements(container, isBody ? ['nav', 'header', 'footer', 'aside', 'form'] : ['nav', 'footer', 'aside', 'form']);

  // Headings become "## text" lines so chunkText can follow the outline.
  t = t.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_m, level: string, inner: string) => {
    const text = cleanInline(inner);
    return text ? `\n\n${'#'.repeat(Number(level))} ${text}\n\n` : '\n\n';
  });
  t = t
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(?:td|th)\s*>/gi, ' | ')
    .replace(/<(?:td|th)\b[^>]*>/gi, '')
    .replace(/<\/?(?:p|div|section|article|main|ul|ol|table|thead|tbody|tr|blockquote|figure|figcaption|dl|dt|dd|pre|hr|details|summary|header|footer|address)\b[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  t = decodeEntities(t);

  const lines = t
    .split('\n')
    .map((line) => line.replace(/[ \t\u00A0]+/g, ' ').replace(/^\s*\|\s*/, '').replace(/\s*\|\s*$/, '').trim());
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  return { title, text };
}

// ---------------------------------------------------------------------------
// Markdown / plain text -> page
// ---------------------------------------------------------------------------

export function markdownToPage(path: string, raw: string): Page {
  let body = raw.replace(/\r\n?/g, '\n');
  let fmTitle = '';

  const fm = body.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    const t = fm[1].match(/^title:\s*(.+)$/m);
    if (t) fmTitle = t[1].trim().replace(/^["']|["']$/g, '');
    body = body.slice(fm[0].length);
  }

  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const fileName = path.split('/').pop() ?? path;
  const firstH1 = body.match(/^#\s+(.+)$/m);
  const title = fmTitle || (firstH1 ? firstH1[1].trim() : '') || fileName.replace(/\.[^.]+$/, '');
  return { kind: 'file', locator: path, title, text: body };
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

function splitLong(paragraph: string, maxChars: number): string[] {
  const out: string[] = [];
  let cur = '';
  const flush = () => {
    if (cur) out.push(cur);
    cur = '';
  };
  for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > maxChars) {
      flush();
      let words = '';
      for (const w of sentence.split(/\s+/)) {
        if (words && words.length + 1 + w.length > maxChars) {
          out.push(words);
          words = w;
        } else {
          words = words ? `${words} ${w}` : w;
        }
      }
      cur = words;
      continue;
    }
    if (cur && cur.length + 1 + sentence.length > maxChars) flush();
    cur = cur ? `${cur} ${sentence}` : sentence;
  }
  flush();
  return out;
}

function overlapTail(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length <= overlapChars) return '';
  const tail = text.slice(-overlapChars);
  const cut = tail.search(/\s/);
  return cut === -1 ? '' : tail.slice(cut).trim();
}

function packParagraphs(paragraphs: string[], o: ChunkOptions): string[] {
  const pieces: string[] = [];
  for (const p of paragraphs) {
    if (p.length <= o.maxChars) pieces.push(p);
    else pieces.push(...splitLong(p, o.maxChars));
  }
  const chunks: string[] = [];
  let cur = '';
  for (const piece of pieces) {
    if (!cur) {
      cur = piece;
    } else if (cur.length + 2 + piece.length <= o.maxChars) {
      cur += `\n\n${piece}`;
    } else {
      chunks.push(cur);
      const tail = overlapTail(cur, o.overlapChars);
      cur = tail && tail.length + 2 + piece.length <= o.maxChars ? `${tail}\n\n${piece}` : piece;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/**
 * Split text into chunks of at most `maxChars`, along headings first, then
 * paragraphs, then sentences. Every chunk remembers the heading path it sat
 * under. A short overlap is repeated at the start of the next chunk within a
 * section so an answer that straddles a boundary is still retrievable.
 */
export function chunkText(text: string, opts: Partial<ChunkOptions> = {}): Chunk[] {
  const o: ChunkOptions = { ...DEFAULT_CHUNK, ...opts };
  if (o.maxChars < 200) throw new Error('chunk.maxChars must be at least 200');
  if (o.overlapChars < 0 || o.overlapChars >= o.maxChars / 2) throw new Error('chunk.overlapChars must be at least 0 and under half of maxChars');

  const sections: Array<{ heading: string; lines: string[] }> = [];
  const stack: string[] = [];
  let current = { heading: '', lines: [] as string[] };
  for (const line of text.split('\n')) {
    const m = line.match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      sections.push(current);
      const level = m[1].length;
      stack[level - 1] = m[2].trim();
      stack.length = level;
      current = { heading: stack.filter(Boolean).join(' > '), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);

  const chunks: Chunk[] = [];
  for (const s of sections) {
    const paragraphs = s.lines.join('\n').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    for (const piece of packParagraphs(paragraphs, o)) chunks.push({ heading: s.heading, text: piece });
  }

  // Drop scraps ("Share", "Read more": under minChars AND under three words),
  // but keep short lines that carry facts ("Open daily 9-5", "Call 0917 123 4567"),
  // and never drop everything.
  const kept = chunks.filter((c) => c.text.length >= o.minChars || c.text.split(/\s+/).length >= 3);
  return chunks.length > 1 && kept.length > 0 ? kept : chunks;
}

// ---------------------------------------------------------------------------
// Pages -> documents
// ---------------------------------------------------------------------------

export function contentHash(locator: string, content: string): string {
  return createHash('sha256').update(`${locator}\n${content}`).digest('hex').slice(0, 32);
}

/** "Title > Section > Subsection", without repeating the title if the first heading is it. */
function contextLine(title: string, heading: string): string {
  const headings = heading ? heading.split(' > ') : [];
  // A page's <title> is often "Home | Site name" and its <h1> just "Home": skip the h1 when the title already says it.
  if (headings.length > 0 && title.toLowerCase().includes(headings[0].toLowerCase())) headings.shift();
  return [title, ...headings].filter(Boolean).join(' > ');
}

export function buildDocuments(pages: Page[], chunkOpts: Partial<ChunkOptions> = {}): Doc[] {
  const docs: Doc[] = [];
  for (const page of pages) {
    const chunks = chunkText(page.text, chunkOpts);
    chunks.forEach((chunk, i) => {
      const ctx = contextLine(page.title, chunk.heading);
      const content = ctx ? `${ctx}\n\n${chunk.text}` : chunk.text;
      docs.push({
        content,
        metadata: {
          source: page.kind,
          locator: page.locator,
          ...(page.kind === 'site' ? { url: page.locator } : { path: page.locator }),
          title: page.title,
          heading: chunk.heading,
          chunk_index: i,
          chunk_count: chunks.length,
          hash: contentHash(page.locator, content),
        },
      });
    });
  }
  return docs;
}

// ---------------------------------------------------------------------------
// Re-ingest planning
// ---------------------------------------------------------------------------

export type ExistingRow = { id: number; hash: string };

export type SyncPlan = { toInsert: Doc[]; toDelete: number[]; unchanged: number };

/**
 * Compare stored rows with freshly built documents by content hash. Only
 * documents with a new hash need an embedding (the paid step); stored rows
 * whose hash no longer appears are removed. Duplicates are matched one for one.
 */
export function planSync(existing: ExistingRow[], incoming: Doc[]): SyncPlan {
  const byHash = new Map<string, number[]>();
  for (const e of existing) {
    const ids = byHash.get(e.hash);
    if (ids) ids.push(e.id);
    else byHash.set(e.hash, [e.id]);
  }
  const kept = new Set<number>();
  const toInsert: Doc[] = [];
  for (const d of incoming) {
    const id = byHash.get(d.metadata.hash)?.shift();
    if (id === undefined) toInsert.push(d);
    else kept.add(id);
  }
  return { toInsert, toDelete: existing.filter((e) => !kept.has(e.id)).map((e) => e.id), unchanged: kept.size };
}

/**
 * Refuse a sync that would wipe most of a knowledge base: a crawl that failed
 * halfway looks exactly like "the site lost half its pages".
 */
export function deletionGuard(existingCount: number, deleteCount: number, force = false): { ok: boolean; reason: string } {
  if (force) return { ok: true, reason: '' };
  if (existingCount >= 10 && deleteCount / existingCount > 0.5)
    return {
      ok: false,
      reason: `this run would delete ${deleteCount} of ${existingCount} stored chunks (more than half). That usually means the crawl failed partway. Check the report, then re-run with --force if it is intended.`,
    };
  return { ok: true, reason: '' };
}

// ---------------------------------------------------------------------------
// URLs, sitemaps, robots.txt
// ---------------------------------------------------------------------------

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid)$/i;

/** http(s) only, no fragment, no tracking parameters, lower-case host. Null if unusable. */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
  return u.toString();
}

export function parseSitemap(xml: string): { urls: string[]; sitemaps: string[] } {
  const locs = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([\s\S]*?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => decodeEntities(m[1].trim())).filter(Boolean);
  return /<sitemapindex\b/i.test(xml) ? { urls: [], sitemaps: locs } : { urls: locs, sitemaps: [] };
}

/** Path rule -> regex anchored at the start. `*` matches anything, a trailing `$` anchors the end. */
function ruleToRegex(rule: string): RegExp {
  const anchoredEnd = rule.endsWith('$');
  const body = (anchoredEnd ? rule.slice(0, -1) : rule).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${body}${anchoredEnd ? '$' : ''}`);
}

export function matchesPathRule(path: string, rule: string): boolean {
  return ruleToRegex(rule).test(path);
}

/**
 * robots.txt check for one user agent. The group for the agent is used if
 * there is one, otherwise the `*` group. The longest matching rule wins and
 * Allow beats Disallow on a tie. An empty Disallow allows everything.
 */
export function isAllowedByRobots(robotsTxt: string, path: string, agent = '*'): boolean {
  type Group = { agents: string[]; rules: Array<{ allow: boolean; rule: string }> };
  const groups: Group[] = [];
  let group: Group | null = null;
  let lastWasAgent = false;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (!group || !lastWasAgent) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === 'allow' || field === 'disallow') && group) {
      lastWasAgent = false;
      if (value) group.rules.push({ allow: field === 'allow', rule: value });
    } else {
      lastWasAgent = false;
    }
  }

  const a = agent.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((x) => x !== '*' && a.includes(x)));
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'));
  let best: { allow: boolean; len: number } | null = null;
  for (const g of chosen)
    for (const r of g.rules) {
      if (!matchesPathRule(path, r.rule)) continue;
      const len = r.rule.length;
      if (!best || len > best.len || (len === best.len && r.allow)) best = { allow: r.allow, len };
    }
  return best ? best.allow : true;
}

export type UrlDecision = { url: string; keep: boolean; reason: string };

/** Normalise, de-duplicate and filter candidate URLs. Order is preserved. */
export function filterUrls(
  candidates: string[],
  opts: { origins: string[]; include: string[]; exclude: string[] },
): UrlDecision[] {
  const seen = new Set<string>();
  const out: UrlDecision[] = [];
  for (const raw of candidates) {
    const url = normalizeUrl(raw);
    if (!url) {
      out.push({ url: raw, keep: false, reason: 'not an http(s) URL' });
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const u = new URL(url);
    if (!opts.origins.includes(u.origin)) {
      out.push({ url, keep: false, reason: 'different site than the configured sitemaps and URLs' });
      continue;
    }
    if (/\.(?:png|jpe?g|gif|webp|svg|ico|pdf|zip|mp4|mp3|css|js|xml|gz)$/i.test(u.pathname)) {
      out.push({ url, keep: false, reason: 'not an HTML page (file extension)' });
      continue;
    }
    const ex = opts.exclude.find((r) => matchesPathRule(u.pathname, r));
    if (ex) {
      out.push({ url, keep: false, reason: `excluded by "${ex}"` });
      continue;
    }
    if (opts.include.length > 0 && !opts.include.some((r) => matchesPathRule(u.pathname, r))) {
      out.push({ url, keep: false, reason: 'not under any include path' });
      continue;
    }
    out.push({ url, keep: true, reason: '' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sources file validation
// ---------------------------------------------------------------------------

export function validateSources(raw: unknown): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { errors: ['sources file must be a JSON object'], warnings };
  const c = raw as Record<string, unknown>;

  const list = (name: string, required = false): string[] => {
    const v = c[name];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) {
      errors.push(`${name} must be an array of non-empty strings`);
      return [];
    }
    if (required && v.length === 0) errors.push(`${name} must not be empty`);
    return v as string[];
  };

  const sitemaps = list('sitemaps');
  const urls = list('urls');
  for (const u of [...sitemaps, ...urls]) if (!normalizeUrl(u)) errors.push(`"${u}" is not a valid http(s) URL`);
  for (const k of ['include', 'exclude'])
    for (const r of list(k)) if (!r.startsWith('/')) errors.push(`${k} rule "${r}" must start with "/"`);

  const dir = c.markdownDir;
  if (dir !== undefined && (typeof dir !== 'string' || !dir.trim())) errors.push('markdownDir must be a non-empty string');
  if (sitemaps.length === 0 && urls.length === 0 && !dir) errors.push('give at least one of sitemaps, urls or markdownDir: there is nothing to ingest');

  const int = (name: string, lo: number, hi: number) => {
    const v = c[name];
    if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) errors.push(`${name} must be an integer from ${lo} to ${hi}`);
  };
  int('maxPages', 1, 2000);
  int('delayMs', 0, 10000);
  if (typeof c.respectRobots !== 'boolean') errors.push('respectRobots must be true or false');
  if (c.respectRobots === false) warnings.push('respectRobots is false: only do this for a site you own');

  if (c.chunk !== undefined) {
    const k = c.chunk as Record<string, unknown>;
    if (typeof k !== 'object' || k === null) errors.push('chunk must be an object');
    else {
      const max = (k.maxChars ?? DEFAULT_CHUNK.maxChars) as number;
      const ov = (k.overlapChars ?? DEFAULT_CHUNK.overlapChars) as number;
      if (!Number.isInteger(max) || max < 200 || max > 4000) errors.push('chunk.maxChars must be an integer from 200 to 4000');
      if (!Number.isInteger(ov) || ov < 0 || ov >= max / 2) errors.push('chunk.overlapChars must be at least 0 and under half of maxChars');
    }
  }
  return { errors, warnings };
}
