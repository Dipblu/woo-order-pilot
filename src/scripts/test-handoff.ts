import { readFileSync, readdirSync } from 'node:fs';
import { classifyHandoff, phrasePattern, UNIVERSAL_KEYWORDS } from '../lib/handoff.js';
import { COMPLAINT_KEYWORDS, classifyIntent } from '../lib/intent.js';
import type { SiteConfig } from '../lib/siteconfig.js';

// Behaviour suite for the generic handoff classifier (src/lib/handoff.ts).
//
// Every industry in template/examples/ is exercised, because the point of the
// classifier is that the same rules work for a restaurant, a property agency,
// a clinic and a software product with only the keyword lists changing.
//
// Cases tagged KNOWN-DEFECT-IN-LIVE show what the production classifier
// (intent.ts) does wrong today. They assert BOTH sides: the live behaviour is
// recorded so nobody "fixes" it by accident, and the generic one is proven
// correct.
// Cases tagged QUIRK are surprising on purpose. Do not change one without
// deciding it.

const load = (name: string): SiteConfig => JSON.parse(readFileSync(`template/examples/${name}.config.json`, 'utf8'));
const CFG = { restaurant: load('restaurant'), property: load('property'), dental: load('dental'), saas: load('saas') };
type Site = keyof typeof CFG;

type Case = { site: Site; name: string; message: string; handoff: boolean; reason?: string; matched?: string };

const CASES: Case[] = [
  // --- built-in: works on any site, even with no keywords at all ---
  { site: 'property', name: 'asks for a human', message: 'Can I talk to a real person please?', handoff: true, reason: 'human_request' },
  { site: 'dental', name: 'speak with someone', message: 'I want to speak with someone about this', handoff: true, reason: 'human_request' },
  { site: 'saas', name: 'call me back', message: 'please call me back tomorrow', handoff: true, reason: 'human_request' },
  { site: 'restaurant', name: 'connect me to a manager', message: 'connect me to a manager', handoff: true, reason: 'human_request' },
  { site: 'property', name: 'the word complaint', message: 'I would like to make a complaint', handoff: true, reason: 'keyword', matched: 'complaint' },
  { site: 'saas', name: 'complaining (suffix)', message: 'I am complaining because it is down', handoff: true, matched: 'complain' },
  { site: 'dental', name: 'unacceptable', message: 'This is unacceptable', handoff: true, matched: 'unacceptable' },
  { site: 'property', name: 'legal threat', message: 'I will take legal action', handoff: true, matched: 'legal action' },
  { site: 'saas', name: 'how do I contact support is a FAQ, not a human request', message: 'How do I contact support?', handoff: false },
  { site: 'dental', name: 'a person asking about staff is a FAQ', message: 'Do you have a dentist who speaks Mandarin?', handoff: false },

  // --- property ---
  { site: 'property', name: 'viewing request', message: 'I want to book a viewing for the 2BR in Makati', handoff: true, matched: 'book a viewing' },
  { site: 'property', name: 'deposit', message: 'How much is the deposit for the condo?', handoff: true, matched: 'deposit' },
  { site: 'property', name: 'plain listing question', message: 'Do you have any 3-bedroom houses in Cebu?', handoff: false },
  { site: 'property', name: 'KNOWN-DEFECT-IN-LIVE: "manager" is not a trigger on a property site', message: 'Who is the property manager of the building?', handoff: false },
  { site: 'property', name: 'cancel + grievance', message: 'I want to cancel my reservation', handoff: true, reason: 'topic_keyword' },
  { site: 'property', name: 'cancel as a policy question', message: 'What is your cancellation policy for viewings?', handoff: false },

  // --- dental ---
  { site: 'dental', name: 'emergency', message: 'I have severe pain and my face is swollen', handoff: true, matched: 'severe pain' },
  { site: 'dental', name: 'bleeding', message: 'my gums are bleeding after the extraction', handoff: true, matched: 'bleeding' },
  { site: 'dental', name: 'plain service question', message: 'How much is teeth whitening?', handoff: false },
  { site: 'dental', name: 'opening hours', message: 'What time do you open on Saturday?', handoff: false },
  { site: 'dental', name: 'reschedule request', message: 'I need to reschedule my appointment', handoff: true, reason: 'topic_keyword' },
  { site: 'dental', name: 'reschedule policy question', message: 'What is your reschedule policy?', handoff: false },

  // --- saas ---
  { site: 'saas', name: 'double charge', message: 'I was charged twice this month', handoff: true, matched: 'charged twice' },
  { site: 'saas', name: 'security', message: 'I think there was a data breach', handoff: true, matched: 'data breach' },
  { site: 'saas', name: 'pricing question', message: 'What does the Pro plan cost?', handoff: false },
  { site: 'saas', name: 'how to export', message: 'How do I export a dashboard to CSV?', handoff: false },
  { site: 'saas', name: 'refund request', message: 'I want a refund', handoff: true, reason: 'topic_keyword' },

  // --- restaurant (the current cociniña vocabulary) ---
  { site: 'restaurant', name: 'cold food', message: 'my food arrived cold', handoff: true, matched: 'arrived cold' },
  { site: 'restaurant', name: 'wrong order', message: 'you sent the wrong order', handoff: true },
  { site: 'restaurant', name: 'menu question', message: 'Do you have vegetarian options?', handoff: false },
  { site: 'restaurant', name: 'delivery time FAQ', message: 'How long does delivery take?', handoff: false },
  { site: 'restaurant', name: 'KNOWN-DEFECT-IN-LIVE: refund policy is a FAQ (faq-001 exists)', message: 'What is your refund policy if my order arrives wrong or incomplete?', handoff: false },
  { site: 'restaurant', name: 'refund request', message: 'I want a refund', handoff: true },
  { site: 'restaurant', name: 'KNOWN-DEFECT-IN-LIVE: "prudent" does not contain "rude"', message: 'Is it prudent to order ahead for a party?', handoff: false },
  { site: 'restaurant', name: 'KNOWN-DEFECT-IN-LIVE: "crude" does not contain "rude"', message: 'Do you use crude palm oil?', handoff: false },

  // --- matching rules ---
  { site: 'restaurant', name: 'curly apostrophe', message: 'the delivery wasn\u2019t on time', handoff: true },
  { site: 'saas', name: 'upper case', message: 'THIS IS UNACCEPTABLE', handoff: true },
  { site: 'saas', name: 'empty message', message: '', handoff: false },
  { site: 'saas', name: 'whitespace only', message: '   \n ', handoff: false },
  { site: 'dental', name: 'plural suffix still matches (swellings -> swelling)', message: 'there are swellings on my cheek', handoff: true, matched: 'swelling' },
  { site: 'saas', name: 'QUIRK: negation is not understood ("no complaints" hands off)', message: 'I have no complaints, great product', handoff: true, matched: 'complaint' },
  { site: 'property', name: 'policy question that also states a grievance still hands off', message: 'What is your refund policy? I never received mine', handoff: true },
];

type Result = { name: string; reason: string };
const failures: Result[] = [];
let total = 0;
const check = (name: string, problem: string | null) => {
  total++;
  if (problem !== null) failures.push({ name, reason: problem || '(check failed with an empty message)' });
};

for (const c of CASES) {
  const r = classifyHandoff(c.message, CFG[c.site]);
  let problem: string | null = null;
  if (r.handoff !== c.handoff) problem = `expected handoff=${c.handoff}, got ${r.handoff} (matched ${JSON.stringify(r.matched)})\n      Message: ${JSON.stringify(c.message)}`;
  else if (c.reason && r.reason !== c.reason) problem = `expected reason ${c.reason}, got ${r.reason}`;
  else if (c.matched && r.matched !== c.matched) problem = `expected matched ${JSON.stringify(c.matched)}, got ${JSON.stringify(r.matched)}`;
  check(`[${c.site}] ${c.name}`, problem);
}

// --- the live defects, recorded against intent.ts so they cannot be "fixed" silently ---
for (const m of ['Is it prudent to order ahead for a party?', 'Do you use crude palm oil?', 'What is your refund policy if my order arrives wrong or incomplete?']) {
  check(`live intent.ts still mis-escalates: ${m}`, classifyIntent(m).intent === 'complaint' ? null : 'intent.ts no longer escalates this: the live defect was fixed, so retire this guard and the KNOWN-DEFECT case it backs');
}

// --- parity: the restaurant example loses nothing from the live keyword list ---
{
  const have = new Set([...CFG.restaurant.handoff.keywords, ...CFG.restaurant.handoff.topicKeywords]);
  const missing = COMPLAINT_KEYWORDS.filter((k) => !have.has(k));
  const extra = [...have].filter((k) => !COMPLAINT_KEYWORDS.includes(k));
  check('restaurant example covers every COMPLAINT_KEYWORD in intent.ts', missing.length ? `missing: ${missing.join(', ')}` : null);
  check('restaurant example adds nothing beyond COMPLAINT_KEYWORDS', extra.length ? `extra: ${extra.join(', ')}` : null);

  const misses = COMPLAINT_KEYWORDS.filter((k) => !classifyHandoff(`this is ${k} honestly`, CFG.restaurant).handoff);
  check('every live complaint keyword, said in a sentence, hands off', misses.length ? `not handed off: ${misses.join(', ')}` : null);
}

// --- parity of the other direction: ordinary FAQ questions never hand off, on any site ---
{
  const faqs = JSON.parse(readFileSync('src/data/faqs.json', 'utf8')) as Array<{ id: string; question: string }>;
  const hit = faqs.filter((f) => classifyHandoff(f.question, CFG.restaurant).handoff).map((f) => `${f.id}: ${f.question}`);
  check('none of the shipped FAQ questions hands off (restaurant config)', hit.length ? `would hand off:\n      ${hit.join('\n      ')}` : null);
}

// --- every shipped example is exercised at least once ---
{
  const exampleFiles = readdirSync('template/examples').filter((f) => f.endsWith('.config.json')).map((f) => f.replace('.config.json', ''));
  const used = new Set(CASES.map((c) => c.site as string));
  const unused = exampleFiles.filter((f) => !used.has(f));
  check('every example config has at least one case', unused.length ? `no cases for: ${unused.join(', ')}` : null);
}

// --- the matcher itself ---
check('phrasePattern: multi-word phrase tolerates extra whitespace', phrasePattern('book a viewing').test('book   a  viewing') ? null : 'did not match');
check('phrasePattern: regex metacharacters in a phrase are literal', phrasePattern('c++ (help)').test('i need c++ (help)') ? null : 'did not match');
check('phrasePattern: no match inside a longer word', phrasePattern('rude').test('prudent') || phrasePattern('rude').test('crude') ? 'matched inside a longer word' : null);
check('phrasePattern: plain suffixes match', ['refunds', 'refunded', 'refund'].every((w) => phrasePattern('refund').test(w)) ? null : 'a suffix did not match');
check('UNIVERSAL_KEYWORDS are all lowercase', UNIVERSAL_KEYWORDS.every((k) => k === k.toLowerCase()) ? null : 'a built-in keyword is not lowercase');

console.log(`\n${total - failures.length}/${total} passed\n`);
if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL  ${f.name}\n      ${f.reason}\n`);
  process.exit(1);
}
