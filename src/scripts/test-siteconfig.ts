import { readFileSync, readdirSync } from 'node:fs';
import { validateSiteConfig } from '../lib/siteconfig.js';

// Tests for the site-config validator (src/lib/siteconfig.ts).
//
// 1. Every shipped example must validate with no errors: if an example rots,
//    a new client starts from a broken file.
// 2. template/site.config.json (the blank starter) must be REJECTED, and only
//    because of its placeholders: a client who forgets to fill it in must hit
//    a wall, not deploy a bot that signs off as "REPLACE_ME".
// 3. Each rule is shown to fire on a minimal broken copy of a good config.

const good = (): any => JSON.parse(readFileSync('template/examples/property.config.json', 'utf8'));

const failures: Array<{ name: string; reason: string }> = [];
let total = 0;
const check = (name: string, problem: string | null) => {
  total++;
  if (problem !== null) failures.push({ name, reason: problem || '(check failed with an empty message)' });
};

// 1. examples
for (const f of readdirSync('template/examples').filter((x) => x.endsWith('.config.json'))) {
  const v = validateSiteConfig(JSON.parse(readFileSync(`template/examples/${f}`, 'utf8')));
  check(`example ${f} validates`, v.errors.length ? v.errors.join('; ') : null);
}

// 2. blank starter
{
  const v = validateSiteConfig(JSON.parse(readFileSync('template/site.config.json', 'utf8')));
  check('blank starter is rejected', v.errors.length ? null : 'a config full of REPLACE_ME passed validation');
  const nonPlaceholder = v.errors.filter((e) => !/placeholder|valid IANA|not an email/.test(e));
  check('blank starter fails only on placeholders, timezone and emails', nonPlaceholder.length ? nonPlaceholder.join('; ') : null);
}

// 3. each rule fires
type Mut = { name: string; mutate: (c: any) => void; expect: RegExp };
const MUTS: Mut[] = [
  { name: 'not an object', mutate: () => {}, expect: /JSON object/ },
  { name: 'missing businessName', mutate: (c) => { delete c.businessName; }, expect: /businessName/ },
  { name: 'empty businessDescription', mutate: (c) => { c.businessDescription = '  '; }, expect: /businessDescription/ },
  { name: 'description repeats the sentence', mutate: (c) => { c.businessDescription = 'A customer support assistant for a clinic'; }, expect: /should complete/ },
  { name: 'bad timezone', mutate: (c) => { c.timezone = 'Manila'; }, expect: /IANA/ },
  { name: 'bad email', mutate: (c) => { c.contact.escalationEmail = 'not-an-email'; }, expect: /escalationEmail/ },
  { name: 'missing contact block', mutate: (c) => { delete c.contact; }, expect: /contact must be an object/ },
  { name: 'uppercase keyword', mutate: (c) => { c.handoff.keywords.push('Refund Now'); }, expect: /must be lowercase/ },
  { name: 'curly apostrophe in decline phrase', mutate: (c) => { c.assistant.declinePhrases.push('i\u2019m not sure'); }, expect: /curly apostrophe/ },
  { name: 'duplicate keyword', mutate: (c) => { c.handoff.keywords.push(c.handoff.keywords[0]); }, expect: /twice/ },
  { name: 'keyword in both lists', mutate: (c) => { c.handoff.topicKeywords.push(c.handoff.keywords[0]); }, expect: /both keywords and topicKeywords/ },
  { name: 'keywords not an array', mutate: (c) => { c.handoff.keywords = 'refund'; }, expect: /handoff.keywords must be an array/ },
  { name: 'no decline phrases', mutate: (c) => { c.assistant.declinePhrases = []; }, expect: /at least 1/ },
  { name: 'guardrail with a backtick', mutate: (c) => { c.assistant.guardrails.push('Say `hello` first'); }, expect: /break the n8n/ },
  { name: 'guardrail with {{', mutate: (c) => { c.assistant.guardrails.push('Use {{ name }}'); }, expect: /break the n8n/ },
  { name: 'guardrail too long', mutate: (c) => { c.assistant.guardrails.push('x'.repeat(401)); }, expect: /split it/ },
  { name: 'threshold above 1', mutate: (c) => { c.retrieval.noMatchThreshold = 1.5; }, expect: /noMatchThreshold/ },
  { name: 'thresholds inverted', mutate: (c) => { c.retrieval.noMatchThreshold = 0.6; c.retrieval.lowConfidenceFloor = 0.4; }, expect: /must not exceed/ },
  { name: 'topK zero', mutate: (c) => { c.retrieval.topK = 0; }, expect: /topK/ },
  { name: 'topK fractional', mutate: (c) => { c.retrieval.topK = 2.5; }, expect: /topK/ },
  { name: 'rate limit zero', mutate: (c) => { c.rateLimit.limit = 0; }, expect: /rateLimit.limit/ },
  { name: 'window too long', mutate: (c) => { c.rateLimit.windowMinutes = 5000; }, expect: /windowMinutes/ },
  { name: 'orderLookup not boolean', mutate: (c) => { c.modules.orderLookup = 'yes'; }, expect: /orderLookup/ },
  { name: 'placeholder left in', mutate: (c) => { c.contact.contactAlt = 'TODO add phone'; }, expect: /placeholder/ },
  { name: 'placeholder hidden in a guardrail', mutate: (c) => { c.assistant.guardrails.push('Mention YOUR BUSINESS first'); }, expect: /placeholder/ },
];

for (const m of MUTS) {
  const cfg = good();
  m.mutate(cfg);
  const v = validateSiteConfig(m.name === 'not an object' ? [] : cfg);
  check(`rule fires: ${m.name}`, [...v.errors, ...v.warnings].some((e) => m.expect.test(e)) ? null : `no error matched ${m.expect}; got: ${[...v.errors, ...v.warnings].join(' | ') || '(none)'}`);
}

// warnings are advisory: they must not block
{
  const cfg = good();
  cfg.handoff.keywords.push('no');
  const v = validateSiteConfig(cfg);
  check('short keyword warns but does not block', v.errors.length === 0 && v.warnings.some((w) => /very short/.test(w)) ? null : `errors ${v.errors} warnings ${v.warnings}`);
  const cfg2 = good();
  cfg2.extra = 1;
  const v2 = validateSiteConfig(cfg2);
  check('unknown top-level key warns', v2.errors.length === 0 && v2.warnings.some((w) => /unknown top-level/.test(w)) ? null : 'no warning');
  const cfg3 = good();
  cfg3._note = 'x';
  check('underscore keys are allowed for notes', validateSiteConfig(cfg3).warnings.length === 0 ? null : 'underscore key warned');
}

console.log(`\n${total - failures.length}/${total} passed\n`);
if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL  ${f.name}\n      ${f.reason}\n`);
  process.exit(1);
}
