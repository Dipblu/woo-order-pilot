import http from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { crawl, readLocalFiles, toPosixPath } from '../lib/sources.js';
import type { SourcesConfig } from '../lib/ingest.js';

// Tests for the crawler and the local-file reader (src/lib/sources.ts).
// The crawler runs against real HTTP servers started on localhost, so the
// fetching, redirect, timeout, robots and sitemap code paths are exercised for
// real, not mocked. Nothing leaves this machine.

const failures: Array<{ name: string; reason: string }> = [];
let total = 0;
function check(name: string, problem: string | null) {
  total++;
  if (problem !== null) failures.push({ name, reason: problem || '(check failed with an empty message)' });
}
const eq = (actual: unknown, expected: unknown): string | null =>
  JSON.stringify(actual) === JSON.stringify(expected) ? null : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
const yes = (cond: boolean, msg: string): string | null => (cond ? null : msg);

const FILLER = 'This sentence is here so the page has enough real text to be worth indexing. '.repeat(4);
const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><nav>Home About</nav><main><h1>${title}</h1><p>${body} ${FILLER}</p></main></body></html>`;

type Hit = { path: string; ua: string | undefined };

async function startServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, origin: string) => void) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    hits.push({ path: req.url ?? '', ua: req.headers['user-agent'] });
    handler(req, res, origin);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, hits, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

const send = (res: http.ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': type, ...extra });
  res.end(body);
};

const cfgFor = (origin: string, over: Partial<SourcesConfig> = {}): SourcesConfig => ({
  sitemaps: [`${origin}/sitemap.xml`],
  urls: [],
  include: [],
  exclude: ['/cart'],
  maxPages: 50,
  delayMs: 0,
  respectRobots: true,
  userAgent: 'TestIngest/9.9',
  ...over,
});

async function main() {
  // A "foreign" site, to prove redirects and sitemap entries pointing at it are refused.
  const foreign = await startServer((req, res) => send(res, 200, 'text/html', page('Foreign', 'should never be indexed')));

  const site = await startServer((req, res, origin) => {
    const p = (req.url ?? '').split('?')[0];
    switch (p) {
      case '/robots.txt':
        return send(res, 200, 'text/plain', 'User-agent: *\nDisallow: /private/\n');
      case '/sitemap.xml':
        return send(
          res,
          200,
          'application/xml',
          `<urlset>${[
            '/', '/about', '/listings/condo', '/private/secret', '/cart', '/logo.png', '/thin', '/broken', '/plain', '/dupe', '/about/?utm_source=x', '/to-foreign', '/slow', '/loop',
          ].map((x) => `<url><loc>${origin}${x}</loc></url>`).join('')}<url><loc>${foreign.origin}/stolen</loc></url></urlset>`,
        );
      case '/':
        return send(res, 200, 'text/html; charset=utf-8', page('Home', 'Welcome to Harbour Point.'));
      case '/about':
        return send(res, 200, 'text/html', page('About us', 'We are a small agency.'));
      case '/listings/condo':
        return send(res, 200, 'text/html', page('2BR Condo', 'Rent is 45,000 per month.'));
      case '/private/secret':
        return send(res, 200, 'text/html', page('Secret', 'private page'));
      case '/cart':
        return send(res, 200, 'text/html', page('Cart', 'cart page'));
      case '/thin':
        return send(res, 200, 'text/html', '<html><body><div id="app"></div><script>render()</script></body></html>');
      case '/broken':
        return send(res, 500, 'text/plain', 'oops');
      case '/plain':
        return send(res, 200, 'text/plain', 'just text');
      case '/dupe':
        return send(res, 200, 'text/html', page('About us', 'We are a small agency.'));
      case '/to-foreign':
        return send(res, 302, 'text/plain', '', { location: `${foreign.origin}/page` });
      case '/hop1':
        return send(res, 301, 'text/plain', '', { location: '/hop2' });
      case '/hop2':
        return send(res, 200, 'text/html', page('Hopped', 'arrived after a same-site redirect'));
      case '/loop':
        return send(res, 302, 'text/plain', '', { location: '/loop' });
      case '/slow':
        return; // never answers
      case '/sitemap-index.xml':
        return send(res, 200, 'application/xml', `<sitemapindex><sitemap><loc>${origin}/s-a.xml</loc></sitemap><sitemap><loc>${origin}/s-b.xml</loc></sitemap></sitemapindex>`);
      case '/sitemap-foreign.xml':
        return send(res, 200, 'application/xml', `<sitemapindex><sitemap><loc>${foreign.origin}/foreign-map.xml</loc></sitemap><sitemap><loc>${origin}/s-a.xml</loc></sitemap></sitemapindex>`);
      case '/s-a.xml':
        return send(res, 200, 'application/xml', `<urlset><url><loc>${origin}/about</loc></url></urlset>`);
      case '/s-b.xml':
        return send(res, 200, 'application/xml', `<urlset><url><loc>${origin}/listings/condo</loc></url></urlset>`);
      default:
        return send(res, 404, 'text/plain', 'nope');
    }
  });

  try {
    // ---- the main crawl
    {
      const r = await crawl(cfgFor(site.origin), { timeoutMs: 400 });
      const urls = r.pages.map((p) => p.locator.replace(site.origin, ''));
      check('crawl: the expected pages are fetched, in sitemap order', eq(urls, ['/', '/about', '/listings/condo', '/hopped-not-listed'].slice(0, 3)));
      check('crawl: titles come from the page', eq(r.pages.map((p) => p.title), ['Home', 'About us', '2BR Condo']));
      check('crawl: page text has no navigation or scripts', yes(r.pages.every((p) => !/Home About|render\(\)/.test(p.text)), 'boilerplate leaked'));
      check('crawl: pages are kind "site"', eq(new Set(r.pages.map((p) => p.kind)).size === 1 && r.pages[0].kind, 'site'));
      const why = (path: string) => r.skipped.find((s) => s.target === site.origin + path)?.reason ?? '(not skipped)';
      check('crawl: robots.txt disallow is honoured and the page is never requested', yes(/robots/.test(why('/private/secret')) && !site.hits.some((h) => h.path === '/private/secret'), why('/private/secret')));
      check('crawl: excluded paths are skipped without a request', yes(/excluded by "\/cart"/.test(why('/cart')) && !site.hits.some((h) => h.path === '/cart'), why('/cart')));
      check('crawl: images are skipped by extension', yes(/file extension/.test(why('/logo.png')), why('/logo.png')));
      check('crawl: a page with no text is reported as probably JavaScript-built', yes(/almost no text.*JavaScript/.test(why('/thin')), why('/thin')));
      check('crawl: a server error is reported, not fatal', eq(why('/broken'), 'HTTP 500'));
      check('crawl: non-HTML responses are skipped', yes(/not an HTML page/.test(why('/plain')), why('/plain')));
      check('crawl: identical content under another URL is skipped', yes(/same content as/.test(why('/dupe')), why('/dupe')));
      check('crawl: a tracking-parameter duplicate collapses into the original URL', yes(!r.skipped.some((s) => s.target.includes('utm_source')) && r.pages.filter((p) => p.locator.endsWith('/about')).length === 1, 'duplicate not collapsed'));
      check('crawl: a redirect to another site is refused and that site is never contacted', yes(/redirects to another site/.test(why('/to-foreign')) && !foreign.hits.some((h) => h.path === '/page'), why('/to-foreign')));
      check('crawl: a sitemap entry on another site is skipped and never contacted', yes(r.skipped.some((s) => s.target === `${foreign.origin}/stolen`) && !foreign.hits.some((h) => h.path === '/stolen'), 'foreign url was contacted or not reported'));
      check('crawl: a request that never answers times out', eq(why('/slow'), 'timed out'));
      check('crawl: a redirect loop is cut off', eq(why('/loop'), 'too many redirects'));
      check('crawl: a redirect loop stops after a handful of requests, not thousands', yes(site.hits.filter((h) => h.path === '/loop').length <= 6, `${site.hits.filter((h) => h.path === '/loop').length} requests`));
      check('crawl: the configured User-Agent is sent on every request', yes(site.hits.every((h) => h.ua === 'TestIngest/9.9'), JSON.stringify([...new Set(site.hits.map((h) => h.ua))])));
      check('crawl: sitemap url count is reported', eq(r.sitemapUrlCount, 15));
    }

    // ---- options
    {
      const r = await crawl(cfgFor(site.origin, { respectRobots: false }), { timeoutMs: 400 });
      check('crawl: respectRobots false does fetch the disallowed page', yes(r.pages.some((p) => p.locator.endsWith('/private/secret')), 'not fetched'));
    }
    {
      const r = await crawl(cfgFor(site.origin, { maxPages: 2 }), { timeoutMs: 400 });
      check('crawl: maxPages caps the pages fetched', eq(r.pages.length, 2));
      check('crawl: pages over the cap are reported', yes(r.skipped.some((s) => /over the maxPages limit/.test(s.reason)), 'no report'));
    }
    {
      const r = await crawl(cfgFor(site.origin, { include: ['/listings'] }), { timeoutMs: 400 });
      check('crawl: include keeps only matching paths from the sitemap', eq(r.pages.map((p) => p.locator.replace(site.origin, '')), ['/listings/condo']));
    }
    {
      const r = await crawl(cfgFor(site.origin, { sitemaps: [], urls: [`${site.origin}/about`, `${site.origin}/hop1`], include: ['/listings'], exclude: ['/about'] }), { timeoutMs: 400 });
      check('crawl: URLs listed by hand ignore include and exclude', eq(r.pages.map((p) => p.title), ['About us', 'Hopped']));
      check('crawl: a same-site redirect is followed', yes(r.pages.some((p) => p.title === 'Hopped'), 'not followed'));
    }
    {
      const r = await crawl(cfgFor(site.origin, { sitemaps: [`${site.origin}/sitemap-index.xml`] }), { timeoutMs: 400 });
      check('crawl: a sitemap index is followed to its child sitemaps', eq(r.pages.map((p) => p.title), ['About us', '2BR Condo']));
    }
    {
      const r = await crawl(cfgFor(site.origin, { sitemaps: [`${site.origin}/missing.xml`, `${site.origin}/sitemap-index.xml`] }), { timeoutMs: 400 });
      check('crawl: a missing sitemap is reported and the others still work', yes(r.pages.length === 2 && r.skipped.some((s) => /sitemap: HTTP 404/.test(s.reason)), JSON.stringify(r.skipped)));
    }
    {
      const r = await crawl(cfgFor(site.origin, { sitemaps: [`${site.origin}/sitemap-foreign.xml`] }), { timeoutMs: 400 });
      check('crawl: a child sitemap on another site is skipped and never contacted', yes(r.skipped.some((s) => /different site/.test(s.reason)) && !foreign.hits.some((h) => h.path === '/foreign-map.xml') && r.pages.length === 1, JSON.stringify(r.skipped)));
    }
    {
      const r = await crawl(cfgFor(site.origin, { sitemaps: [`${site.origin}/sitemap.xml.gz`] }), { timeoutMs: 400 });
      check('crawl: a .gz sitemap is refused with advice', yes(/compressed sitemaps/.test(r.skipped[0]?.reason ?? ''), JSON.stringify(r.skipped)));
    }
    {
      const slept: number[] = [];
      const r = await crawl(cfgFor(site.origin, { sitemaps: [], urls: [`${site.origin}/about`, `${site.origin}/listings/condo`], delayMs: 250 }), { timeoutMs: 400, sleep: async (ms) => void slept.push(ms) });
      check('crawl: waits delayMs between page requests, not before the first', eq([r.pages.length, slept], [2, [250]]));
    }
    {
      const r = await crawl(cfgFor('http://127.0.0.1:1', { sitemaps: ['http://127.0.0.1:1/sitemap.xml'] }), { timeoutMs: 400 });
      check('crawl: an unreachable site gives a report, not a crash', yes(r.pages.length === 0 && r.skipped.length === 1, JSON.stringify(r.skipped)));
    }
    {
      let calls = 0;
      const fake = (async () => { calls++; return new Response('<html><body><main><p>' + 'x'.repeat(5) + '</p></main></body></html>', { headers: { 'content-type': 'text/html' } }); }) as unknown as typeof fetch;
      await crawl(cfgFor('http://h.example', { sitemaps: [], urls: ['http://h.example/a'], respectRobots: false }), { fetchImpl: fake });
      check('crawl: a custom fetch implementation is used', eq(calls, 1));
    }
  } finally {
    await site.close();
    await foreign.close();
  }

  // ---- local files
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ingest-files-'));
  try {
    await mkdir(path.join(dir, 'sub'));
    await mkdir(path.join(dir, 'node_modules'));
    await writeFile(path.join(dir, 'b.md'), '# Parking\n\nResidents may park on level 2.');
    await writeFile(path.join(dir, 'a.txt'), 'Opening hours are nine to five.');
    await writeFile(path.join(dir, 'sub', 'c.md'), '---\ntitle: Pets\n---\nSmall pets allowed.');
    await writeFile(path.join(dir, '.hidden.md'), 'secret');
    await writeFile(path.join(dir, 'node_modules', 'd.md'), 'vendor');
    await writeFile(path.join(dir, 'image.png'), 'png');
    await writeFile(path.join(dir, 'empty.md'), '   \n');
    await writeFile(path.join(dir, 'big.md'), 'x'.repeat(1_000_001));
    const r = await readLocalFiles(dir);
    check('files: .md and .txt are read in path order with forward-slash paths', eq(r.pages.map((p) => p.locator), ['a.txt', 'b.md', 'sub/c.md']));
    check('files: titles come from front matter, heading or file name', eq(r.pages.map((p) => p.title), ['a', 'Parking', 'Pets']));
    check('files: hidden files and node_modules are ignored silently', yes(!r.pages.some((p) => /hidden|node_modules/.test(p.locator)) && !r.skipped.some((s) => /hidden|node_modules/.test(s.target)), 'picked up'));
    check('files: other types, empty and oversized files are reported', eq(r.skipped.map((s) => s.target).sort(), ['big.md', 'empty.md', 'image.png']));
    check('files: pages are kind "file"', eq(new Set(r.pages.map((p) => p.kind)).size === 1 && r.pages[0].kind, 'file'));
    check('files: Windows-style separators become forward slashes', eq([toPosixPath('sub\\deep\\c.md'), toPosixPath('a.txt')], ['sub/deep/c.md', 'a.txt']));
    let msg = '';
    try {
      await readLocalFiles(path.join(dir, 'nope'));
    } catch (e: any) {
      msg = e.message;
    }
    check('files: a missing folder is a clear error', yes(/does not exist/.test(msg), msg || 'did not throw'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  console.log(`\n${total - failures.length}/${total} passed\n`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`FAIL  ${f.name}\n      ${f.reason}\n`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('test-sources crashed:', err);
  process.exit(1);
});
