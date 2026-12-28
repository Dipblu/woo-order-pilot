// Generic "does this message need a human?" classifier for the template.
//
// Replaces the food-delivery COMPLAINT_KEYWORDS list in intent.ts for any
// non-restaurant site. The site supplies its own words through SiteConfig;
// the rules for HOW words are matched live here and are the same for every
// industry.
//
// Differences from intent.ts, each fixing a defect found in the live
// classifier (pinned in test-handoff.ts):
//   1. Whole-word matching. intent.ts uses substring matching, so "prudent"
//      contains "rude" and "crude oil" contains "rude" -> false complaint.
//   2. Policy questions. "what is your refund policy?" is a FAQ, not a
//      grievance; intent.ts escalates it as a complaint.
//   3. A short built-in set that works anywhere: asking for a person, and
//      the words "complaint" / "unacceptable".
//
// This is the second copy of logic that will live in an n8n Code node
// ("Classify Handoff"); a sync test will guard it, same as intent.ts.
//
// Keep this file free of n8n globals ($, $json, item).

import type { SiteConfig } from './siteconfig.js';

export type HandoffReason = 'human_request' | 'keyword' | 'topic_keyword';

export type HandoffResult = {
  handoff: boolean;
  reason: HandoffReason | null;
  /** The phrase that triggered the handoff, for logs and debugging. */
  matched: string | null;
};

/** Phrases that mean "get me a person", in any industry. Whole-word matched. */
export const UNIVERSAL_KEYWORDS = ['complaint', 'complain', 'unacceptable', 'legal action', 'lawsuit'];

/** "talk to a human", "speak with someone", "chat to a real person", ... */
const HUMAN_REQUEST =
  /(?<![a-z0-9])(?:talk|speak|chat|connect|transfer)(?:\s+me)?\s+(?:to|with)\s+(?:a|an|the|your)?\s*(?:real\s+|live\s+)?(?:human|person|people|agent|representative|rep|someone|somebody|manager|staff|team\s+member|supervisor)(?![a-z0-9])|(?<![a-z0-9])(?:real\s+person|live\s+agent|human\s+agent|call\s+me(?:\s+back)?|have\s+someone\s+(?:call|contact)\s+me)(?![a-z0-9])/;

/** Does the message read as "what is the policy / how does it work"? */
const POLICY_QUESTION =
  /(?<![a-z0-9])(?:policy|policies|terms\s+and\s+conditions|how\s+(?:do|does|can|long|much|many|soon)|what\s+(?:is|are|happens)|do\s+you\s+(?:offer|have|accept|allow|provide)|is\s+there|are\s+there)(?![a-z0-9])/;

/** Signals that the person is describing something that went wrong for them. */
const GRIEVANCE =
  /(?<![a-z0-9])(?:i|we)\s+(?:want|need|demand|expect)(?![a-z0-9])|(?<![a-z0-9])(?:never|still|again)(?![a-z0-9])|(?<![a-z0-9])(?:was|were|has|have|had)\s+(?:not|never|been)(?![a-z0-9])|(?<![a-z0-9])not\s+(?:received|delivered|arrived|working|refunded|provided)(?![a-z0-9])/;

/** Lowercase, straight apostrophes, contractions expanded. For matching only. */
export function normalize(message: string): string {
  return message
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\bcan't\b/g, 'cannot')
    .replace(/\bwon't\b/g, 'will not')
    .replace(/n't\b/g, ' not')
    .replace(/(\w)'s\b/g, '$1 is');
}

const patternCache = new Map<string, RegExp>();

/**
 * Whole-word pattern for a phrase. Allows a plain suffix so "refund" also
 * matches "refunds" / "refunded" and "complain" matches "complaining".
 */
export function phrasePattern(phrase: string): RegExp {
  let p = patternCache.get(phrase);
  if (!p) {
    const body = normalize(phrase.trim())
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\s+/g, '\\s+');
    p = new RegExp(`(?<![a-z0-9])${body}(?:s|es|ed|d|ing)?(?![a-z0-9])`);
    patternCache.set(phrase, p);
  }
  return p;
}

function firstMatch(text: string, phrases: readonly string[]): string | null {
  for (const phrase of phrases) if (phrasePattern(phrase).test(text)) return phrase;
  return null;
}

export function classifyHandoff(rawMessage: string | null | undefined, cfg: Pick<SiteConfig, 'handoff'>): HandoffResult {
  const text = normalize((rawMessage || '').trim());
  if (!text) return { handoff: false, reason: null, matched: null };

  const human = text.match(HUMAN_REQUEST);
  if (human) return { handoff: true, reason: 'human_request', matched: human[0] };

  const universal = firstMatch(text, UNIVERSAL_KEYWORDS);
  if (universal) return { handoff: true, reason: 'keyword', matched: universal };

  const site = firstMatch(text, cfg.handoff.keywords);
  if (site) return { handoff: true, reason: 'keyword', matched: site };

  const topic = firstMatch(text, cfg.handoff.topicKeywords);
  if (topic) {
    const isPolicyQuestion = POLICY_QUESTION.test(text) && !GRIEVANCE.test(text);
    if (!isPolicyQuestion) return { handoff: true, reason: 'topic_keyword', matched: topic };
  }

  return { handoff: false, reason: null, matched: null };
}
