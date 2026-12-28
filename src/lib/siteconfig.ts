// Site configuration for the reusable chatbot template.
//
// ONE file per client site (template/site.config.json) holds everything that
// changes between businesses: who they are, who to hand off to, the industry
// rules the assistant must follow, and the tuning numbers. The workflow
// generator (later increment) stamps these values into the n8n export; the
// handoff classifier in src/lib/handoff.ts reads the same object.
//
// `validateSiteConfig` is the gate: a config that fails it must not be
// stamped into a workflow. It returns messages, it never throws, so a CLI can
// print every problem in one run instead of one at a time.
//
// Keep this file free of n8n globals and of node:fs, so tests stay pure.

export type SiteConfig = {
  businessName: string;
  /** One sentence completing "a customer support assistant for ...". */
  businessDescription: string;
  /** IANA zone, used for timestamps in escalation emails and alerts. */
  timezone: string;
  contact: {
    /** Where handoff emails are delivered. */
    escalationEmail: string;
    /** Sender address of those emails (must be allowed by the SMTP account). */
    fromEmail: string;
    /** Address shown to customers in replies. */
    contactEmail: string;
    /** Optional second channel shown to customers (social page, phone, form URL). */
    contactAlt?: string;
  };
  assistant: {
    /** Industry rules, one plain sentence each. Appended to the fixed generic rules. */
    guardrails: string[];
    /**
     * Phrases that mean "the model declined". Lowercase, straight apostrophes.
     * Used only to decide what goes in the unanswered-questions log.
     */
    declinePhrases: string[];
  };
  handoff: {
    /** Always hand off to a human when one of these appears. */
    keywords: string[];
    /**
     * Hand off on these too, UNLESS the message reads as a policy question
     * ("what is your refund policy?"). Put topic words here, not anger words.
     */
    topicKeywords: string[];
  };
  retrieval: {
    topK: number;
    /** Below this top similarity no answer is attempted. */
    noMatchThreshold: number;
    /** A decline with top similarity below this is logged as a knowledge gap. */
    lowConfidenceFloor: number;
  };
  rateLimit: {
    limit: number;
    windowMinutes: number;
  };
  modules: {
    /** Order-status lookup against a store backend. Off for most sites. */
    orderLookup: boolean;
  };
};

export type Validation = { errors: string[]; warnings: string[] };

const PLACEHOLDER = /\b(REPLACE_ME|TODO|TBD|CHANGEME|YOUR[_ -]?(BUSINESS|EMAIL|NAME))\b/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Collect every string in the config so placeholders are found anywhere. */
function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => allStrings(x, out));
  else if (isRecord(v)) Object.values(v).forEach((x) => allStrings(x, out));
  return out;
}

export function validateSiteConfig(raw: unknown): Validation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isRecord(raw)) return { errors: ['config must be a JSON object'], warnings };
  const c = raw;

  const str = (path: string, v: unknown, max = 300): string | null => {
    if (typeof v !== 'string' || v.trim() === '') {
      errors.push(`${path} must be a non-empty string`);
      return null;
    }
    if (v.length > max) errors.push(`${path} is ${v.length} characters; keep it under ${max}`);
    return v;
  };
  const section = (name: string): Record<string, unknown> | null => {
    if (!isRecord(c[name])) {
      errors.push(`${name} must be an object`);
      return null;
    }
    return c[name] as Record<string, unknown>;
  };
  const stringList = (path: string, v: unknown, opts: { minItems: number; maxItems: number; lowercase: boolean }) => {
    if (!Array.isArray(v)) {
      errors.push(`${path} must be an array of strings`);
      return;
    }
    if (v.length < opts.minItems) errors.push(`${path} needs at least ${opts.minItems} item(s), has ${v.length}`);
    if (v.length > opts.maxItems) errors.push(`${path} has ${v.length} items; the limit is ${opts.maxItems}`);
    const seen = new Set<string>();
    v.forEach((item, i) => {
      if (typeof item !== 'string' || item.trim() === '') {
        errors.push(`${path}[${i}] must be a non-empty string`);
        return;
      }
      if (opts.lowercase) {
        if (item !== item.toLowerCase()) errors.push(`${path}[${i}] "${item}" must be lowercase`);
        if (/[\u2018\u2019]/.test(item)) errors.push(`${path}[${i}] "${item}" has a curly apostrophe; use '`);
        if (item.trim().length < 3) warnings.push(`${path}[${i}] "${item}" is very short and will match inside many sentences`);
      }
      if (item !== item.trim()) errors.push(`${path}[${i}] "${item}" has leading or trailing spaces`);
      const key = item.trim().toLowerCase();
      if (seen.has(key)) errors.push(`${path} lists "${item}" twice`);
      seen.add(key);
    });
  };

  str('businessName', c.businessName, 80);
  const desc = str('businessDescription', c.businessDescription, 200);
  if (desc && /^(a|an|the)\s+customer support/i.test(desc))
    warnings.push('businessDescription should complete "a customer support assistant for ...", not repeat it');
  const tz = str('timezone', c.timezone, 60);
  if (tz && !isValidZone(tz)) errors.push(`timezone "${tz}" is not a valid IANA zone (example: Asia/Manila)`);

  const contact = section('contact');
  if (contact) {
    for (const k of ['escalationEmail', 'fromEmail', 'contactEmail']) {
      const v = str(`contact.${k}`, contact[k], 120);
      if (v && !EMAIL.test(v)) errors.push(`contact.${k} "${v}" is not an email address`);
    }
    if (contact.contactAlt !== undefined) str('contact.contactAlt', contact.contactAlt, 200);
  }

  const assistant = section('assistant');
  if (assistant) {
    stringList('assistant.guardrails', assistant.guardrails, { minItems: 0, maxItems: 12, lowercase: false });
    if (Array.isArray(assistant.guardrails))
      assistant.guardrails.forEach((g, i) => {
        if (typeof g === 'string' && g.length > 400) errors.push(`assistant.guardrails[${i}] is ${g.length} characters; split it into shorter rules`);
        if (typeof g === 'string' && /[`$]|\{\{/.test(g))
          errors.push(`assistant.guardrails[${i}] contains a backtick, $ or {{ ; these break the n8n template literal`);
      });
    stringList('assistant.declinePhrases', assistant.declinePhrases, { minItems: 1, maxItems: 40, lowercase: true });
  }

  const handoff = section('handoff');
  if (handoff) {
    stringList('handoff.keywords', handoff.keywords, { minItems: 0, maxItems: 120, lowercase: true });
    stringList('handoff.topicKeywords', handoff.topicKeywords, { minItems: 0, maxItems: 60, lowercase: true });
    if (Array.isArray(handoff.keywords) && Array.isArray(handoff.topicKeywords)) {
      const a = new Set((handoff.keywords as unknown[]).map((x) => String(x).toLowerCase()));
      for (const t of handoff.topicKeywords as unknown[])
        if (a.has(String(t).toLowerCase())) errors.push(`handoff: "${t}" is in both keywords and topicKeywords`);
      if (a.size === 0 && (handoff.topicKeywords as unknown[]).length === 0)
        warnings.push('handoff has no site keywords; only the built-in "talk to a person" and complaint phrases will hand off');
    }
  }

  const r = section('retrieval');
  if (r) {
    const k = r.topK;
    if (!Number.isInteger(k) || (k as number) < 1 || (k as number) > 20) errors.push('retrieval.topK must be an integer from 1 to 20');
    const no = r.noMatchThreshold;
    const lo = r.lowConfidenceFloor;
    const unit = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 1;
    if (!unit(no)) errors.push('retrieval.noMatchThreshold must be a number from 0 to 1');
    if (!unit(lo)) errors.push('retrieval.lowConfidenceFloor must be a number from 0 to 1');
    if (unit(no) && unit(lo) && (no as number) > (lo as number))
      errors.push('retrieval.noMatchThreshold must not exceed lowConfidenceFloor (no answer is attempted below the first, so the second would never apply)');
    if (unit(no) && (no as number) === 0) warnings.push('retrieval.noMatchThreshold is 0: the bot will try to answer from unrelated text');
  }

  const rl = section('rateLimit');
  if (rl) {
    if (!Number.isInteger(rl.limit) || (rl.limit as number) < 1) errors.push('rateLimit.limit must be a positive integer');
    if (!Number.isInteger(rl.windowMinutes) || (rl.windowMinutes as number) < 1 || (rl.windowMinutes as number) > 1440)
      errors.push('rateLimit.windowMinutes must be an integer from 1 to 1440');
  }

  const modules = section('modules');
  if (modules && typeof modules.orderLookup !== 'boolean') errors.push('modules.orderLookup must be true or false');

  for (const s of allStrings(c)) if (PLACEHOLDER.test(s)) errors.push(`placeholder text left in the config: "${s.slice(0, 60)}"`);

  const known = new Set(['businessName', 'businessDescription', 'timezone', 'contact', 'assistant', 'handoff', 'retrieval', 'rateLimit', 'modules']);
  for (const k of Object.keys(c)) if (!known.has(k) && !k.startsWith('_')) warnings.push(`unknown top-level key "${k}" is ignored`);

  return { errors, warnings };
}
