import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import {
  buildDocuments,
  deletionGuard,
  planSync,
  validateSources,
  type Doc,
  type SourceKind,
  type SourcesConfig,
  type SyncPlan,
} from '../lib/ingest.js';
import { crawl, readLocalFiles, type Skipped } from '../lib/sources.js';
import { embed } from '../lib/embeddings.js';

// Generic knowledge-base ingest: website pages and local markdown/text files
// -> chunks -> embeddings -> the `documents` table.
//
//   npm run ingest:site -- --dry-run                 fetch and chunk, send nothing anywhere
//   npm run ingest:site -- --dry-run --preview p.json  ...and write every chunk to p.json to read
//   npm run ingest:site                              the real run
//   npm run ingest:site -- --sources other.json      use another sources file
//   npm run ingest:site -- --force                   allow deleting more than half of a source
//
// A re-run only embeds chunks that are new or changed (the paid step) and
// removes chunks whose text no longer exists. Rows with metadata.source of
// 'faq' and 'product' are never touched: this script only owns 'site' and 'file'.

const EMBEDDING_USD_PER_MILLION_TOKENS = 0.02; // text-embedding-3-small; approximate, check OpenAI's pricing page

type Args = { sources: string; dryRun: boolean; preview: string | null; force: boolean };

function parseArgs(argv: string[]): Args {
  const a: Args = { sources: 'template/sources.json', dryRun: false, preview: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--dry-run') a.dryRun = true;
    else if (v === '--force') a.force = true;
    else if (v === '--sources') a.sources = argv[++i] ?? fail('--sources needs a file path');
    else if (v === '--preview') a.preview = argv[++i] ?? fail('--preview needs a file path');
    else fail(`unknown option ${v}`);
  }
  if (a.preview && !a.dryRun) fail('--preview only works together with --dry-run');
  return a;
}

function fail(msg: string): never {
  console.error(`\n${msg}\n`);
  process.exit(1);
}

function groupSkipped(skipped: Skipped[]): void {
  if (skipped.length === 0) return;
  console.log(`  skipped ${skipped.length}:`);
  for (const s of skipped.slice(0, 25)) console.log(`    - ${s.target}\n        ${s.reason}`);
  if (skipped.length > 25) console.log(`    ... and ${skipped.length - 25} more`);
}

const approxTokens = (docs: Doc[]) => Math.ceil(docs.reduce((n, d) => n + d.content.length, 0) / 4);
const approxCost = (tokens: number) => (tokens / 1_000_000) * EMBEDDING_USD_PER_MILLION_TOKENS;

async function main() {
  const args = parseArgs(process.argv.slice(2));

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(args.sources, 'utf8'));
  } catch (err: any) {
    fail(
      err?.code === 'ENOENT'
        ? `Sources file not found: ${args.sources}\nCopy template/sources.example.json to template/sources.json and edit it.`
        : `Could not read ${args.sources}: ${err.message}`,
    );
  }
  const v = validateSources(raw);
  for (const w of v.warnings) console.log(`warning: ${w}`);
  if (v.errors.length > 0) fail(`${args.sources} is not valid:\n  - ${v.errors.join('\n  - ')}`);
  const cfg = { include: [], exclude: [], sitemaps: [], urls: [], ...(raw as object) } as unknown as SourcesConfig;

  const siteConfigured = cfg.sitemaps.length > 0 || cfg.urls.length > 0;
  const fileConfigured = Boolean(cfg.markdownDir);
  const byKind: Partial<Record<SourceKind, Doc[]>> = {};

  if (siteConfigured) {
    console.log('Crawling website pages...');
    const r = await crawl(cfg);
    console.log(`  sitemap URLs found: ${r.sitemapUrlCount}   pages fetched: ${r.pages.length}`);
    groupSkipped(r.skipped);
    if (r.pages.length === 0) fail('No pages could be fetched, so nothing was changed. Fix the problems listed above.');
    byKind.site = buildDocuments(r.pages, cfg.chunk);
    console.log(`  -> ${byKind.site.length} chunks from ${r.pages.length} pages`);
  }

  if (fileConfigured) {
    console.log(`Reading files from ${cfg.markdownDir}...`);
    const r = await readLocalFiles(cfg.markdownDir!);
    console.log(`  files read: ${r.pages.length}`);
    groupSkipped(r.skipped);
    if (r.pages.length === 0) fail('No usable files were found, so nothing was changed.');
    byKind.file = buildDocuments(r.pages, cfg.chunk);
    console.log(`  -> ${byKind.file.length} chunks from ${r.pages.length} files`);
  }

  const all = [...(byKind.site ?? []), ...(byKind.file ?? [])];
  const tokens = approxTokens(all);
  console.log(`\nTotal: ${all.length} chunks, about ${tokens.toLocaleString()} tokens (embedding all of them would cost about $${approxCost(tokens).toFixed(4)}).`);

  if (args.dryRun) {
    if (args.preview) {
      await writeFile(args.preview, JSON.stringify(all.map((d) => ({ ...d.metadata, content: d.content })), null, 2));
      console.log(`Wrote every chunk to ${args.preview}. Read it before the real run.`);
    }
    console.log('Dry run: nothing was sent to OpenAI or written to the database.');
    return;
  }

  // --- real run: plan everything first, write only if every plan is safe ---
  const { pool } = await import('../lib/db.js'); // loaded here so --dry-run needs no database settings
  try {
    const plans: Array<{ kind: SourceKind; plan: SyncPlan; existing: number }> = [];
    for (const kind of Object.keys(byKind) as SourceKind[]) {
      const res = await pool.query('select id, metadata->>\'hash\' as hash from documents where metadata->>\'source\' = $1', [kind]);
      const existing = res.rows.map((r: { id: string | number; hash: string | null }) => ({ id: Number(r.id), hash: r.hash ?? '' }));
      const plan = planSync(existing, byKind[kind]!);
      const guard = deletionGuard(existing.length, plan.toDelete.length, args.force);
      console.log(`\n[${kind}] stored ${existing.length}: keep ${plan.unchanged}, add ${plan.toInsert.length}, remove ${plan.toDelete.length}`);
      if (!guard.ok) fail(`[${kind}] ${guard.reason}\nNothing was changed.`);
      plans.push({ kind, plan, existing: existing.length });
    }

    const newDocs = plans.flatMap((p) => p.plan.toInsert);
    if (newDocs.length > 0) {
      const t = approxTokens(newDocs);
      console.log(`\nEmbedding ${newDocs.length} new or changed chunks (about ${t.toLocaleString()} tokens, about $${approxCost(t).toFixed(4)})...`);
    }

    // Embed first (slow, can fail), then write each source in one transaction.
    const vectors = new Map<string, number[]>();
    if (newDocs.length > 0) {
      const embeddings = await embed(newDocs.map((d) => d.content));
      newDocs.forEach((d, i) => vectors.set(d.metadata.hash, embeddings[i]));
    }

    const client = await pool.connect();
    try {
      for (const { kind, plan } of plans) {
        await client.query('BEGIN');
        try {
          if (plan.toDelete.length > 0) await client.query('delete from documents where id = any($1::bigint[])', [plan.toDelete]);
          for (const d of plan.toInsert) {
            await client.query('insert into documents (content, metadata, embedding) values ($1, $2, $3::vector)', [
              d.content,
              d.metadata,
              JSON.stringify(vectors.get(d.metadata.hash)),
            ]);
          }
          await client.query('COMMIT');
          console.log(`[${kind}] done: ${plan.toInsert.length} added, ${plan.toDelete.length} removed, ${plan.unchanged} untouched.`);
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('\nIngest failed:', err?.message ?? err);
  process.exit(1);
});
