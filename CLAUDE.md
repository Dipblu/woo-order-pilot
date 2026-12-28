\# Learning Mode



I'm an aspiring AI engineer building a portfolio. I need to understand everything

you build well enough to explain and defend it in an interview or client call.



\## Before making changes

\- Tell me what you're about to do and why, in plain language.

\- If there are multiple reasonable approaches, name them, say which you chose, and why.

\- Flag anything that could break existing code or cost money (API calls, paid services).



\## While working

\- Explain new concepts, libraries, or patterns the first time they appear.

\- Comment non-obvious code with the reasoning, not just what the line does.

\- When you touch an API, webhook, or auth flow, explain how data moves:

&#x20; what's sent, what comes back, and where it goes next.



\## After making changes

End every task with:

1\. \*\*What changed\*\*: files touched and what each does now

2\. \*\*How it works\*\*: the flow from input to output, step by step

3\. \*\*Why this way\*\*: key decisions and tradeoffs

4\. \*\*What could go wrong\*\*: likely failure points and how to debug them

5\. \*\*Check my understanding\*\*: 2-3 questions about this code. Don't give answers unless I ask.



\## Rules

\- Don't shorten explanations unless I say "quick mode".

\- If I say "deep dive on X", explain X line by line.

\- If something I ask for is a bad idea, say so before doing it.

\- Never silently change files I didn't ask about.

\- After each significant task, append a short entry to LEARNING.md

&#x20; (what we built, key concepts, what I should review).



\# Project: Order Pilot



n8n-based AI support agent for a WooCommerce store. RAG over Supabase (Postgres + pgvector),

Claude as the LLM, OpenAI text-embedding-3-small for embeddings. Repo contents: n8n workflow

JSON exports (n8n/), TypeScript ingestion scripts, the chat widget (order-pilot-widget.js),

SQL migrations (migrations/), and docs (PROJECT\_NOTES.md, README.md).



\## Limits of what you can do

\- You cannot reach n8n, Supabase, or WordPress directly. When a change needs the UI,

&#x20; give exact click-by-click steps, say WHERE each node or setting goes, and provide the

&#x20; actual code, SQL, or expression to paste.

\- After you edit a workflow JSON, remind me to import it into n8n.

&#x20; After I change something in the n8n UI, remind me to re-export it and commit,

&#x20; so the repo never drifts from the live workflow.



\## Known bug patterns (check for these)

\- Bare `$json` in Code or Postgres nodes often points at the wrong upstream node

&#x20; and fails silently. Prefer `$('Node Name').item.json...` and flag any bare `$json`.

\- A Postgres node that returns zero rows outputs zero items and kills the branch.

&#x20; Write queries so they always return exactly one row.

\- Editing data in WooCommerce changes nothing for the chatbot until the ingest is re-run.



\## Direction

Order Pilot is becoming a reusable template for other sites. Flag anything hardcoded

to the current store (names, URLs, emails, keywords) so it can be made configurable.

