import {
  DEFAULT_CHUNK,
  buildDocuments,
  chunkText,
  decodeEntities,
  deletionGuard,
  filterUrls,
  htmlToText,
  isAllowedByRobots,
  markdownToPage,
  matchesPathRule,
  normalizeUrl,
  parseSitemap,
  planSync,
  validateSources,
  type Doc,
  type Page,
} from '../lib/ingest.js';

// Offline tests for the generic ingest building blocks (src/lib/ingest.ts).
// No network, no database. The crawler is tested separately (test-sources.ts)
// and the SQL half of the CLI is NOT covered here: see docs/TESTING.md.

const failures: Array<{ name: string; reason: string }> = [];
let total = 0;
function check(name: string, problem: string | null) {
  total++;
  if (problem !== null) failures.push({ name, reason: problem || '(check failed with an empty message)' });
}
const eq = (actual: unknown, expected: unknown): string | null =>
  JSON.stringify(actual) === JSON.stringify(expected) ? null : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
const yes = (cond: boolean, msg: string): string | null => (cond ? null : msg);

// ---------------------------------------------------------------- HTML -> text

const PAGE = `<!doctype html><html><head><title>Two-bedroom condo &amp; parking | Harbour Point</title>
<meta property="og:title" content="2BR Condo in Makati">
<style>.x{color:red}</style><script>var secret = "do not index";</script></head>
<body>
<div class="cookie">We use cookies to improve your visit</div>
<header><nav><a href="/">Home</a><a href="/listings">Listings</a></nav></header>
<main>
  <script>window.tracker = 'body script must not leak';</script>
  <h1>2BR Condo in Makati</h1>
  <p>Bright corner unit on the 18th floor.<br>Includes one parking slot.</p>
  <h2>Price</h2>
  <ul><li>Rent: &#8369;45,000 per month</li><li>Deposit: 2 months</li></ul>
  <!-- internal note: price > 99, hidden comment, old price -->
  <table><tr><th>Unit</th><th>Size</th></tr><tr><td>18B</td><td>62&nbsp;sqm</td></tr></table>
  <form action="/enquire"><input name="email"><button>Send</button></form>
  <aside>Related listings you may like</aside>
</main>
<footer>&copy; 2026 Harbour Point. All rights reserved.</footer>
</body></html>`;

{
  const r = htmlToText(PAGE);
  check('html: title prefers og:title', eq(r.title, '2BR Condo in Makati'));
  check('html: scripts, styles, comments never reach the text', yes(!/secret|color:red|hidden comment|old price|body script/.test(r.text), `leaked: ${r.text}`));
  check('html: content outside <main> (a cookie banner) is not indexed', yes(!/cookies/.test(r.text), r.text));
  check('html: nav, header, footer, aside, form are dropped', yes(!/Listings|All rights|Related listings|Send/.test(r.text), `boilerplate kept: ${r.text}`));
  check('html: headings become markdown lines', yes(/^# 2BR Condo in Makati$/m.test(r.text) && /^## Price$/m.test(r.text), r.text));
  check('html: list items become "- " lines', yes(/^- Rent: \u20B145,000 per month$/m.test(r.text) && /^- Deposit: 2 months$/m.test(r.text), r.text));
  check('html: <br> breaks the line', yes(/18th floor\.\nIncludes one parking slot\./.test(r.text), r.text));
  check('html: numeric and named entities decode', yes(/\u20B145,000/.test(r.text) && /62 sqm/.test(r.text), r.text));
  check('html: table cells stay readable', yes(/Unit \| Size/.test(r.text) && /18B \| 62 sqm/.test(r.text), r.text));
}
{
  const r = htmlToText('<html><head><title>Plain</title></head><body><header><h1>Site name</h1><nav>menu</nav></header><p>Body copy here.</p><footer>foot</footer></body></html>');
  check('html: with no <main>, body fallback also drops header/nav/footer', yes(r.text === 'Body copy here.', JSON.stringify(r.text)));
}
{
  const r = htmlToText('<html><body><div><article><header><h1>Our story</h1></header><p>Founded in 2010.</p></article></div></body></html>');
  check('html: inside <article> a <header> is kept (the headline lives there)', yes(/# Our story/.test(r.text) && /Founded in 2010/.test(r.text), r.text));
}
{
  const r = htmlToText('<main><p>Use &lt;script&gt; carefully &amp; always.</p></main>');
  check('html: escaped tags stay literal text, not markup', yes(r.text === 'Use <script> carefully & always.', JSON.stringify(r.text)));
}
{
  const r = htmlToText('<title>Only a title</title><p>no body tag</p>');
  check('html: fragment without <body> still yields text', yes(r.text === 'no body tag' && r.title === 'Only a title', JSON.stringify(r)));
  check('html: empty input is empty, not a crash', eq(htmlToText(''), { title: '', text: '' }));
  check('html: title falls back to the first <h1>', eq(htmlToText('<main><h1>Fallback &amp; co</h1><p>x</p></main>').title, 'Fallback & co'));
}
check('entities: invalid numeric reference is dropped, not thrown', eq(decodeEntities('a&#99999999999;b'), 'ab'));
check('entities: unknown named entity is left as is', eq(decodeEntities('a&bogus;b'), 'a&bogus;b'));
check('entities: hex reference', eq(decodeEntities('&#x20B1;'), '\u20B1'));

// ---------------------------------------------------------------- markdown

{
  const p = markdownToPage('faq/pets.md', '---\ntitle: "Pet policy"\n---\n# Ignored heading\nPets are **welcome** in [selected units](https://x.example/units).\n\n---\n\nSee ![floor plan](plan.png).\n<!-- draft -->');
  check('markdown: front-matter title wins', eq(p.title, 'Pet policy'));
  check('markdown: front matter, links, bold, rules, comments are cleaned', yes(p.text === '# Ignored heading\nPets are welcome in selected units.\n\nSee floor plan.', JSON.stringify(p.text)));
  check('markdown: locator is the relative path, kind is file', eq([p.kind, p.locator], ['file', 'faq/pets.md']));
}
check('markdown: title falls back to first # heading', eq(markdownToPage('a.md', 'intro\n# Opening hours\nMon-Fri').title, 'Opening hours'));
check('markdown: then to the file name', eq(markdownToPage('docs/Parking Rules.txt', 'No parking on the ramp.').title, 'Parking Rules'));
check('markdown: CRLF files work', eq(markdownToPage('a.md', '# T\r\n\r\nBody\r\n').text, '# T\n\nBody'));

// ---------------------------------------------------------------- chunking

const para = (n: number, ch = 'a') => `${ch.repeat(n)}.`;
{
  const c = chunkText('# Hours\n\nOpen Monday to Friday, nine to five, and closed on public holidays.');
  check('chunk: short text is one chunk with its heading', eq(c, [{ heading: 'Hours', text: 'Open Monday to Friday, nine to five, and closed on public holidays.' }]));
}
{
  const c = chunkText('# Rentals\n\n## Deposit\n\nTwo months deposit is required for every lease.\n\n## Pets\n\nSmall pets are allowed with a signed pet agreement.');
  check('chunk: each section is its own chunk, with the full heading path', eq(c.map((x) => x.heading), ['Rentals > Deposit', 'Rentals > Pets']));
}
{
  const c = chunkText('# A\n\n### Deep\n\nSkipped a level but still fine for chunking.');
  check('chunk: a skipped heading level does not break the path', eq(c[0].heading, 'A > Deep'));
}
{
  const body = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ${'word '.repeat(60)}`.trim()).join('\n\n');
  const c = chunkText(body, { maxChars: 700, overlapChars: 0 });
  check('chunk: no chunk exceeds maxChars', yes(c.every((x) => x.text.length <= 700), `longest ${Math.max(...c.map((x) => x.text.length))}`));
  check('chunk: paragraphs are packed, not one chunk each', yes(c.length < 12 && c.length > 1, `${c.length} chunks`));
  check('chunk: no text is lost when overlap is 0', eq(c.map((x) => x.text).join('\n\n'), body));
}
{
  let n = 0;
  const words = (count: number) => Array.from({ length: count }, () => `w${n++}`).join(' ');
  const body = Array.from({ length: 6 }, () => words(50)).join('\n\n');
  const c = chunkText(body, { maxChars: 500, overlapChars: 100 });
  const repeated = c.length > 1 && c.slice(1).every((x, i) => {
    const prev = c[i].text.trim().split(/\s+/);
    return x.text.startsWith(prev.slice(-4).join(' ')) || x.text.includes(prev.slice(-3).join(' '));
  });
  check('chunk: overlap repeats the end of the previous chunk at the start of the next', yes(repeated, JSON.stringify(c.map((x) => x.text.slice(0, 30)))));
  check('chunk: overlap never pushes a chunk past maxChars', yes(c.every((x) => x.text.length <= 500), 'too long'));
  const tight = chunkText(Array.from({ length: 4 }, () => words(95).slice(0, 480)).join('\n\n'), { maxChars: 500, overlapChars: 100 });
  check('chunk: when the overlap would not fit beside a nearly full paragraph it is dropped, not allowed to overflow', yes(tight.length === 4 && tight.every((x) => x.text.length <= 500), JSON.stringify(tight.map((x) => x.text.length))));
}
{
  const long = Array.from({ length: 30 }, (_, i) => `This is sentence ${i} of one very long paragraph.`).join(' ');
  const c = chunkText(long, { maxChars: 300, overlapChars: 0 });
  check('chunk: one huge paragraph is split on sentence ends', yes(c.length > 1 && c.every((x) => x.text.length <= 300 && /[.]$/.test(x.text)), JSON.stringify(c.map((x) => x.text.length))));
}
{
  const c = chunkText('x'.repeat(2500), { maxChars: 1000, overlapChars: 0 });
  check('chunk: an unbroken string with no spaces is still cut', yes(c.length >= 1 && c.every((x) => x.text.length > 0), `${c.length}`));
}
{
  const words = ('lorem ' as string).repeat(900);
  const c = chunkText(words, { maxChars: 700, overlapChars: 0 });
  check('chunk: a sentence longer than maxChars is cut on word boundaries', yes(c.length > 1 && c.every((x) => x.text.length <= 700 && !/^\S*ore\b|lore$/.test(x.text)), `${c.length} chunks`));
}
{
  const c = chunkText('# Page\n\nA proper paragraph with enough words to count as content.\n\n## Related\n\nRead more');
  check('chunk: scraps like "Share" are dropped when real content exists', eq(c.length, 1));
  check('chunk: but a page that is only a scrap is kept', eq(chunkText('Hi').length, 1));
  const facts = chunkText('# Contact\n\nCall us any time of day for a quick answer about your booking.\n\n## Hours\n\nOpen daily 9-5');
  check('chunk: a short line that carries a fact is kept (hours, phone numbers)', yes(facts.some((x) => x.text === 'Open daily 9-5'), JSON.stringify(facts)));
}
check('chunk: empty text gives no chunks', eq(chunkText(''), []));
check('chunk: rejects a silly maxChars', yes((() => { try { chunkText('x', { maxChars: 50, overlapChars: 0 }); return false; } catch (e: any) { return /maxChars/.test(e.message); } })(), 'did not throw about maxChars'));
check('chunk: rejects an overlap of half the chunk or more', yes((() => { try { chunkText('x', { maxChars: 400, overlapChars: 200 }); return false; } catch { return true; } })(), 'did not throw'));
check('chunk: defaults are 1200 / 150 / 40', eq(DEFAULT_CHUNK, { maxChars: 1200, overlapChars: 150, minChars: 40 }));

// ---------------------------------------------------------------- documents

const PAGES: Page[] = [
  { kind: 'site', locator: 'https://h.example/condo', title: '2BR Condo', text: '# 2BR Condo\n\nBright corner unit.\n\n## Price\n\nRent is 45,000 per month.' },
  { kind: 'file', locator: 'faq/pets.md', title: 'Pet policy', text: 'Small pets are welcome with a signed agreement.' },
];
const DOCS: Doc[] = buildDocuments(PAGES);
{
  check('docs: one document per chunk', eq(DOCS.length, 3));
  check('docs: content carries the title and heading path for retrieval', yes(DOCS[1].content.startsWith('2BR Condo > Price\n\n') && DOCS[1].content.includes('45,000'), DOCS[1].content));
  check('docs: the title is not repeated when the first heading equals it', yes(DOCS[0].content.startsWith('2BR Condo\n\n') && !DOCS[0].content.startsWith('2BR Condo > 2BR Condo'), DOCS[0].content));
  {
    const d = buildDocuments([{ kind: 'site', locator: 'https://h.example/', title: 'Home | Harbour Point', text: '# Home\n\nWelcome to the agency, where every enquiry gets a reply.\n\n## Contact\n\nEmail hello@h.example for anything.' }]);
    check('docs: an h1 already contained in the <title> is not repeated in the context line', eq(d.map((x) => x.content.split('\n')[0]), ['Home | Harbour Point', 'Home | Harbour Point > Contact']));
  }
  check('docs: site pages record url, file pages record path', eq([DOCS[0].metadata.url, DOCS[0].metadata.path, DOCS[2].metadata.url, DOCS[2].metadata.path], ['https://h.example/condo', undefined, undefined, 'faq/pets.md']));
  check('docs: metadata.source is "site" or "file", never "faq" or "product" (their resync deletes by it)', eq(DOCS.map((d) => d.metadata.source), ['site', 'site', 'file']));
  check('docs: chunk_index and chunk_count are filled in', eq(DOCS.slice(0, 2).map((d) => [d.metadata.chunk_index, d.metadata.chunk_count]), [[0, 2], [1, 2]]));
  check('docs: hash is stable across runs', eq(buildDocuments(PAGES).map((d) => d.metadata.hash), DOCS.map((d) => d.metadata.hash)));
  check('docs: hashes are unique per chunk', eq(new Set(DOCS.map((d) => d.metadata.hash)).size, 3));
  const moved = buildDocuments([{ ...PAGES[1], locator: 'faq/other.md' }])[0];
  check('docs: the same text at another location gets a different hash', yes(moved.metadata.hash !== DOCS[2].metadata.hash, 'same hash'));
}

// ---------------------------------------------------------------- change planning

{
  const stored = DOCS.map((d, i) => ({ id: 100 + i, hash: d.metadata.hash }));
  const same = planSync(stored, DOCS);
  check('plan: re-running with identical content embeds nothing', eq([same.toInsert.length, same.toDelete, same.unchanged], [0, [], 3]));

  const edited = buildDocuments([{ ...PAGES[0], text: PAGES[0].text.replace('45,000', '48,000') }, PAGES[1]]);
  const p = planSync(stored, edited);
  check('plan: an edited section is re-embedded, the rest is kept', eq([p.toInsert.length, p.unchanged], [1, 2]));
  check('plan: the stale row of the edited section is deleted', eq(p.toDelete, [101]));
  check('plan: the replacement carries the new text', yes(p.toInsert[0].content.includes('48,000'), p.toInsert[0].content));

  const gone = planSync(stored, DOCS.slice(0, 2));
  check('plan: a removed source has its rows deleted', eq([gone.toInsert.length, gone.toDelete], [0, [102]]));

  const fresh = planSync([], DOCS);
  check('plan: an empty store inserts everything', eq([fresh.toInsert.length, fresh.toDelete.length], [3, 0]));

  const dupe = planSync([{ id: 1, hash: 'h' }, { id: 2, hash: 'h' }], [{ ...DOCS[0], metadata: { ...DOCS[0].metadata, hash: 'h' } }]);
  check('plan: duplicate stored rows are matched one for one, the extra one is deleted', eq([dupe.unchanged, dupe.toDelete, dupe.toInsert.length], [1, [2], 0]));

  const twoIncoming = planSync([{ id: 1, hash: 'h' }], [DOCS[0], DOCS[1]].map((d) => ({ ...d, metadata: { ...d.metadata, hash: 'h' } })));
  check('plan: two identical incoming chunks need two stored rows, so the second is inserted', eq([twoIncoming.unchanged, twoIncoming.toInsert.length], [1, 1]));

  const legacy = planSync([{ id: 7, hash: '' }], DOCS.slice(0, 1));
  check('plan: a legacy row with no hash is replaced', eq([legacy.toDelete, legacy.toInsert.length], [[7], 1]));
}
{
  check('guard: normal churn is allowed', eq(deletionGuard(100, 20).ok, true));
  check('guard: deleting more than half of a real knowledge base is refused', eq(deletionGuard(100, 60).ok, false));
  check('guard: exactly half is allowed', eq(deletionGuard(100, 50).ok, true));
  check('guard: tiny stores are not blocked', eq(deletionGuard(4, 4).ok, true));
  check('guard: --force overrides', eq(deletionGuard(100, 100, true).ok, true));
  check('guard: the refusal says what to do', yes(/--force/.test(deletionGuard(100, 100).reason), 'no hint'));
}

// ---------------------------------------------------------------- URLs, sitemaps, robots

check('url: fragment and tracking parameters are removed, real ones kept', eq(normalizeUrl('HTTPS://Example.com/a?utm_source=x&id=7&fbclid=z#top'), 'https://example.com/a?id=7'));
check('url: mailto and javascript are rejected', eq([normalizeUrl('mailto:a@b.c'), normalizeUrl('javascript:alert(1)'), normalizeUrl('nonsense')], [null, null, null]));
check('url: ftp is rejected', eq(normalizeUrl('ftp://example.com/x'), null));

{
  const urlset = `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
    <url><loc>https://h.example/</loc></url>
    <url><loc> https://h.example/a?x=1&amp;y=2 </loc><image:image><image:loc>https://h.example/p.jpg</image:loc></image:image></url>
    <url><loc><![CDATA[https://h.example/b]]></loc></url></urlset>`;
  check('sitemap: urlset locs, entities decoded, CDATA unwrapped, image:loc ignored', eq(parseSitemap(urlset), { urls: ['https://h.example/', 'https://h.example/a?x=1&y=2', 'https://h.example/b'], sitemaps: [] }));
  const index = '<sitemapindex><sitemap><loc>https://h.example/s1.xml</loc></sitemap><sitemap><loc>https://h.example/s2.xml</loc></sitemap></sitemapindex>';
  check('sitemap: an index returns child sitemaps, not urls', eq(parseSitemap(index), { urls: [], sitemaps: ['https://h.example/s1.xml', 'https://h.example/s2.xml'] }));
  check('sitemap: garbage gives nothing, not a crash', eq(parseSitemap('<html>not a sitemap</html>'), { urls: [], sitemaps: [] }));
}

{
  const robots = `# comment
User-agent: *
Disallow: /private/
Disallow: /search$
Allow: /private/public-note
Disallow: /*.pdf$

User-agent: BadBot
Disallow: /

User-agent: OrderPilotIngest
User-agent: OtherBot
Disallow: /drafts/
`;
  check('robots: plain Disallow blocks', eq(isAllowedByRobots(robots, '/private/x', 'SomeBrowser'), false));
  check('robots: a longer Allow overrides a shorter Disallow', eq(isAllowedByRobots(robots, '/private/public-note', 'SomeBrowser'), true));
  check('robots: unmatched paths are allowed', eq(isAllowedByRobots(robots, '/about', 'SomeBrowser'), true));
  check('robots: $ anchors the end', eq([isAllowedByRobots(robots, '/search', 'x'), isAllowedByRobots(robots, '/search/results', 'x')], [false, true]));
  check('robots: * wildcard', eq([isAllowedByRobots(robots, '/files/a.pdf', 'x'), isAllowedByRobots(robots, '/files/a.pdfx', 'x')], [false, true]));
  check('robots: another bot\'s group does not apply to us', eq(isAllowedByRobots(robots, '/anything', 'OrderPilotIngest/1.0'), true));
  check('robots: our own group replaces the * group', eq([isAllowedByRobots(robots, '/private/x', 'OrderPilotIngest/1.0'), isAllowedByRobots(robots, '/drafts/x', 'OrderPilotIngest/1.0')], [true, false]));
  check('robots: Disallow: / for a named bot blocks that bot only', eq([isAllowedByRobots(robots, '/', 'BadBot/2'), isAllowedByRobots(robots, '/', 'Chrome')], [false, true]));
  check('robots: Allow beats Disallow when both match with the same length', eq(isAllowedByRobots('User-agent: *\nDisallow: /x\nAllow: /x', '/x/y', 'a'), true));
  check('robots: a dot in a rule is literal, not "any character"', eq([isAllowedByRobots('User-agent: *\nDisallow: /file.html', '/fileXhtml', 'a'), isAllowedByRobots('User-agent: *\nDisallow: /file.html', '/file.html', 'a')], [true, false]));
  check('robots: an empty Disallow allows everything', eq(isAllowedByRobots('User-agent: *\nDisallow:', '/x', 'a'), true));
  check('robots: no robots.txt content allows everything', eq(isAllowedByRobots('', '/x', 'a'), true));
}

check('rule: prefix match', eq([matchesPathRule('/cart/items', '/cart'), matchesPathRule('/blog/cart-tips', '/cart')], [true, false]));
check('rule: * wildcard', eq(matchesPathRule('/en/tag/red', '/*/tag/'), true));

{
  const origins = ['https://h.example'];
  const d = filterUrls(
    [
      'https://h.example/about',
      'https://h.example/about#team',
      'https://h.example/listings/condo?utm_source=fb',
      'https://h.example/cart',
      'https://h.example/img/p.jpg',
      'https://other.example/about',
      'https://h.example/contact',
      'mailto:a@b.c',
      'https://h.example/blog/post',
    ],
    { origins, include: ['/about', '/listings', '/blog'], exclude: ['/blog/draft', '/cart'] },
  );
  const kept = d.filter((x) => x.keep).map((x) => x.url);
  check('filter: keeps real pages, de-duplicates, strips tracking', eq(kept, ['https://h.example/about', 'https://h.example/listings/condo', 'https://h.example/blog/post']));
  check('filter: every drop has a reason', yes(d.filter((x) => !x.keep).every((x) => x.reason.length > 0), 'missing reason'));
  check('filter: other sites are never kept, even under an included path', yes(!kept.some((u) => u.includes('other.example')), 'foreign url kept'));
  check('filter: a path outside every include rule is dropped', yes(d.some((x) => x.url === 'https://h.example/contact' && !x.keep && /include/.test(x.reason)), JSON.stringify(d.filter((x) => x.url.endsWith('/contact')))));
  const reasons = Object.fromEntries(d.filter((x) => !x.keep).map((x) => [x.url, x.reason]));
  check('filter: exclude and extension reasons are specific', yes(/excluded by "\/cart"/.test(reasons['https://h.example/cart']) && /file extension/.test(reasons['https://h.example/img/p.jpg']), JSON.stringify(reasons)));
  const none = filterUrls(['https://h.example/x'], { origins, include: [], exclude: [] });
  check('filter: empty include means keep everything', eq(none[0].keep, true));
}

// ---------------------------------------------------------------- sources file

const goodSources = () => ({ sitemaps: ['https://h.example/sitemap.xml'], urls: [], include: [], exclude: ['/cart'], markdownDir: 'content', maxPages: 200, delayMs: 300, respectRobots: true, chunk: { maxChars: 1200, overlapChars: 150 } });
{
  check('sources: a good file is valid', eq(validateSources(goodSources()).errors, []));
  const bad: Array<[string, (c: any) => void, RegExp]> = [
    ['not an object', (c) => Object.keys(c).forEach((k) => delete c[k]), /at least one of/],
    ['bad sitemap url', (c) => { c.sitemaps = ['not a url']; }, /not a valid/],
    ['ftp url', (c) => { c.urls = ['ftp://h.example/x']; }, /not a valid/],
    ['exclude without slash', (c) => { c.exclude = ['cart']; }, /must start with/],
    ['maxPages zero', (c) => { c.maxPages = 0; }, /maxPages/],
    ['maxPages missing', (c) => { delete c.maxPages; }, /maxPages/],
    ['negative delay', (c) => { c.delayMs = -1; }, /delayMs/],
    ['respectRobots missing', (c) => { delete c.respectRobots; }, /respectRobots/],
    ['tiny chunks', (c) => { c.chunk = { maxChars: 50 }; }, /maxChars/],
    ['overlap too big', (c) => { c.chunk = { maxChars: 400, overlapChars: 300 }; }, /overlapChars/],
    ['blank markdownDir', (c) => { c.markdownDir = ' '; }, /markdownDir/],
    ['list with a number in it', (c) => { c.urls = [5]; }, /array of non-empty strings/],
  ];
  for (const [name, mutate, re] of bad) {
    const c = goodSources();
    mutate(c);
    if (name === 'not an object') {
      c.sitemaps = [];
      c.urls = [];
      delete (c as any).markdownDir;
    }
    const v = validateSources(c);
    check(`sources: rule fires: ${name}`, yes(v.errors.some((e) => re.test(e)), `got ${JSON.stringify(v.errors)}`));
  }
  check('sources: a non-object is rejected', yes(validateSources([]).errors.length === 1, 'accepted an array'));
  check('sources: respectRobots false warns but does not block', yes((() => { const c = goodSources(); c.respectRobots = false; const v = validateSources(c); return v.errors.length === 0 && v.warnings.length === 1; })(), 'wrong'));
}

console.log(`\n${total - failures.length}/${total} passed\n`);
if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL  ${f.name}\n      ${f.reason}\n`);
  process.exit(1);
}
