# Order Pilot as a template

How this repo becomes a support chatbot for any website, whatever the industry.

Status: **in progress.** The built parts are marked ✅. The rest is the plan,
and is marked ⏳. Nothing here touches the live cociniña workflow
(`n8n/rag-chat-workflow.json`); the template is built beside it.

Decisions confirmed by Dennis on 2026-10-28: industry text lives in config-file
slots; the knowledge base is loaded from site pages plus files; work is
delivered as files plus a PowerShell block; the live workflow stays untouched.

Last verified: 2026-10-27.

---

## The idea in one paragraph

Everything that differs between businesses lives in **one file per site**,
`template/site.config.json`. A validator rejects it until it is complete. A
generator (⏳) stamps it into a copy of the workflow. Everything that does not
differ (retrieval, rate limiting, escalation plumbing, logging, the widget) is
fixed code that is already tested. Setting up a new site is: fill in the
file, load the site's content, generate, import, test.

## Core and add-ons

| Part | Where it lives | Status |
|---|---|---|
| **Core**: webhook, rate limit, embed, retrieve, relevance gate, answer, decline logging, handoff to a human, weekly digest | `n8n/` (generated copy per site) | ⏳ generator |
| **Add-on: order lookup** (WooCommerce / any store backend) | `modules.orderLookup = true` | exists for cociniña only; not part of the generic core |
| **Add-on: lead capture** (property viewings, clinic bookings: collect name, contact, preference, then hand off) | planned | ⏳ |
| **Widget** | `widget/` | already generic apart from colours and title |

A site with no orders (most of them) gets the core and nothing else. That is
the default, so a property agency never carries order-lookup nodes it cannot
use.

## The config file

```
businessName          "Harbour Point Realty"
businessDescription   completes "a customer support assistant for ..."
timezone              IANA zone, for timestamps in handoff emails
contact               escalationEmail, fromEmail, contactEmail, contactAlt?
assistant.guardrails  industry rules, one plain sentence each
assistant.declinePhrases   what the model says when it declines (for the gap log)
handoff.keywords      always hand off to a person
handoff.topicKeywords hand off unless it reads as a policy question
retrieval             topK, noMatchThreshold, lowConfidenceFloor
rateLimit             limit, windowMinutes
modules.orderLookup   true / false
```

Four filled-in examples are in `template/examples/`: `restaurant` (the current
cociniña behaviour, kept equivalent on keywords), `property`, `dental`, `saas`.
Copy the nearest one, not the blank starter, and edit it. The blank starter
`template/site.config.json` is deliberately invalid: it is full of
`REPLACE_ME`, and the validator refuses it.

### Where the industry knowledge goes

Two places, and only two:

1. **`assistant.guardrails`**: rules the model must follow. Property: never
   state a price the context does not give; never give legal or mortgage
   advice. Dental: never diagnose; emergencies go to a phone call. These are
   appended to a fixed set of generic rules (answer only from context, plain
   text, say so when unsure).
2. **The knowledge base**: the facts themselves. Guardrails say how to behave;
   they are not where listings, prices or opening hours go.

This reverses an earlier decision in `PORTING.md` ("rewrite the prompt, don't
reconfigure it"). That decision was right while the prompt was one food shop's
wording. Now the generic rules are fixed and only designated prose slots are
per-site, so a site owner edits sentences in a file instead of a prompt inside
a node.

### Tuning numbers are per-site and unverified

`noMatchThreshold` 0.2 and `lowConfidenceFloor` 0.5 were tuned by eye against
cociniña's content (see `TESTING.md`). They are **defaults, not truths**.
A new site with different content needs them re-checked against its own
questions. The validator only checks they are sane (0 to 1, ordered).

## Handoff: `src/lib/handoff.ts` ✅

Decides whether a message should go to a human. Built-in for every industry:
asking for a person ("speak to someone", "call me back") and the words
complaint / unacceptable / legal action. The site adds its own words.

It differs from the live `intent.ts` on purpose. Three defects in the live
classifier are recorded in `test-handoff.ts` and avoided here:

| Live behaviour (intent.ts) | Cause | Generic classifier |
|---|---|---|
| "is it prudent to order ahead?" is escalated | substring match: "prudent" contains "rude" | whole-word match |
| "who is the property manager?" would be escalated on a property site | "manager" in a fixed list | keywords come from config |
| "what is your refund policy?" is escalated, though FAQ-001 answers it | any occurrence of "refund" | topic keywords skip policy questions unless the message also states a grievance |

The live workflow is **not** changed by this. If you want the two bugs fixed
for cociniña too, that is a separate, deliberate change to the most
failure-prone node in the workflow.

Known limit, pinned as a test: negation is not understood. "I have no
complaints" hands off.

## What is built, what is next

| Step | Status |
|---|---|
| Config schema and validator (`src/lib/siteconfig.ts`, `npm run test:siteconfig`) | ✅ |
| Generic handoff classifier (`src/lib/handoff.ts`, `npm run test:handoff`) | ✅ |
| Four example configs, one blank starter | ✅ |
| Generic knowledge ingest: URL list or sitemap, markdown, FAQ files, re-ingest on a schedule | ⏳ |
| Workflow generator: production export in, site config in, template workflow out; credential IDs stripped; graph-integrity guard | ⏳ |
| Sync test: "Classify Handoff" node vs `handoff.ts` | ⏳ (after the node exists) |
| Lead-capture add-on | ⏳ |
| `PORTING.md` rewritten as a setup checklist | ⏳ |

## What cannot be tested from here

The generated workflow can be checked structurally (every connection target
exists, every `$('Node')` reference resolves, no cociniña text survives, the
config has every key). It cannot be run: there is no n8n here. The first
import goes into a **staging copy** of n8n, never onto the live instance, and
the real test is a handful of questions through the widget.

## Per-client, not multi-tenant

One deployment per client: their own n8n workflow copy, their own Supabase
project, their own SMTP account. Simpler to reason about, no cross-client data
leak possible, and it matches how freelance work is sold. The cost is that a
fix to the template has to be re-applied to each client. If you reach five or
more clients, that is the point to revisit.
