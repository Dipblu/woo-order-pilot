import { readFileSync } from 'node:fs';
import { ORDER_KEYWORDS, COMPLAINT_KEYWORDS, classifyIntent, type PendingState } from '../lib/intent.js';

// Drift guard.
//
// src/lib/intent.ts is a second copy of logic that also lives inside the
// n8n "Classify Intent" node, because n8n Code nodes cannot import from
// this repo. Two copies drift silently — that is exactly the class of bug
// this project keeps hitting.
//
// This test reads the exported workflow JSON and asserts the parts most
// likely to be edited in the n8n UI still match intent.ts. It does not
// prove the whole node is identical; it proves the keyword lists and the
// extraction regexes are.

const WORKFLOW_PATH = 'n8n/rag-chat-workflow.json';
const NODE_NAME = 'Classify Intent';

function getNodeCode(): string {
  const wf = JSON.parse(readFileSync(WORKFLOW_PATH, 'utf8'));
  const node = (wf.nodes || []).find((n: any) => n.name === NODE_NAME);
  if (!node) throw new Error(`Node "${NODE_NAME}" not found in ${WORKFLOW_PATH}`);
  const code = node.parameters?.jsCode;
  if (!code) throw new Error(`Node "${NODE_NAME}" has no jsCode`);
  return code;
}

/** Pull a `const NAME = [ ... ];` array literal out of the node source. */
function extractArray(code: string, name: string): string[] {
  const start = code.indexOf(`const ${name} = [`);
  if (start === -1) throw new Error(`${name} not found in node code`);
  const open = code.indexOf('[', start);
  const close = code.indexOf('];', open);
  if (close === -1) throw new Error(`${name} array is not terminated`);
  const body = code.slice(open + 1, close);

  const items: string[] = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    items.push((m[1] ?? m[2]).replace(/\\'/g, "'").replace(/\\"/g, '"'));
  }
  return items;
}


// Behaviour parity. Runs the REAL n8n node code against the canonical
// classifyIntent() on a spread of messages, including every phone case. The
// regex/keyword checks above catch edits to strings; this catches edits to logic.
const PARITY_CASES: { message: string; pending?: PendingState }[] = [
  { message: "What's on the menu?" },
  { message: 'where is my order?' },
  { message: 'where is order 771' },
  { message: 'how can I cancel my order?' },
  { message: 'my order was cancelled without warning' },
  { message: '#771 hermosodennis2@gmail.com' },
  { message: 'order 771 a@b.com phone ending 4567' },
  { message: 'order 771 a@b.com last 4 digits of my phone number is 4567' },
  { message: 'order 771 a@b.com 09171234567' },
  { message: 'order 771 a@b.com +63 917 123 4567' },
  { message: 'order 771 a@b.com 0917-123-4567' },
  { message: 'a@b.com 09171234567' },
  { message: '771 a@b.com 4567' },
  { message: '771, a@b.com, 4567' },
  { message: 'order 771 a@b.com 4567' },
  { message: 'phone ending 4567, order 771, a@b.com' },
  { message: 'order 1234 a@b.com phone 4567' },
  { message: 'my phone is down, order 1234 a@b.com' },
  { message: 'order 1234' },
  { message: '4567' },
  { message: '4567 771 a@b.com' },
  { message: 'my order never arrived, order 771, a@b.com, phone ending 4567' },
  { message: 'my order never arrived, order 771, a@b.com' },
  { message: '4567', pending: { pending_intent: 'order_status', pending_order_number: '771', pending_email: 'a@b.com', pending_question: 'where is my order' } },
  { message: "it's 4567.", pending: { pending_intent: 'order_status', pending_order_number: '771', pending_email: 'a@b.com' } },
  { message: 'a@b.com 4567', pending: { pending_intent: 'order_status', pending_order_number: '771' } },
  { message: 'c@d.com', pending: { pending_intent: 'order_status', pending_order_number: '771', pending_email: 'a@b.com', pending_phone_last4: '4567' } },
  { message: '4567', pending: { pending_intent: 'order_status' } },
  { message: 'a@b.com', pending: { pending_intent: 'order_status', pending_order_number: '771' } },
];

const PARITY_FIELDS = ['question', 'intent', 'orderNumber', 'email', 'phoneLast4', 'isContinuation'] as const;

function runNodeCode(code: string, message: string, pending: PendingState): Record<string, unknown> {
  const $ = (name: string) => {
    if (name === 'Webhook - Chat') return { item: { json: { body: { question: message, sessionId: 'sess-1' } } } };
    if (name === 'Load Pending Intent') return { item: { json: pending } };
    throw new Error(`parity harness: unexpected node reference "${name}"`);
  };
  const out = new Function('$', code)($) as { json: Record<string, unknown> }[];
  return out[0].json;
}

function parityDiffs(code: string): string[] {
  const diffs: string[] = [];
  for (const tc of PARITY_CASES) {
    const pending = tc.pending ?? {};
    const node = runNodeCode(code, tc.message, pending);
    const canon = classifyIntent(tc.message, pending) as unknown as Record<string, unknown>;
    for (const f of PARITY_FIELDS) {
      if (node[f] !== canon[f]) {
        diffs.push(`"${tc.message}"${tc.pending ? ' (pending)' : ''} -> ${f}: n8n ${JSON.stringify(node[f])}, intent.ts ${JSON.stringify(canon[f])}`);
      }
    }
  }
  return diffs;
}

type Check = { name: string; run: (code: string) => string[] };

function compareLists(label: string, live: string[], canonical: string[]): string[] {
  const diffs: string[] = [];
  const liveSet = new Set(live);
  const canonSet = new Set(canonical);
  for (const k of canonical) if (!liveSet.has(k)) diffs.push(`missing from n8n: "${k}"`);
  for (const k of live) if (!canonSet.has(k)) diffs.push(`extra in n8n: "${k}"`);
  if (diffs.length === 0 && live.length !== canonical.length) {
    diffs.push(`${label} length differs: n8n ${live.length}, intent.ts ${canonical.length}`);
  }
  return diffs;
}

const CHECKS: Check[] = [
  {
    name: 'n8n node behaves like intent.ts on the parity cases (incl. phone last-4)',
    run: (code) => parityDiffs(code),
  },
  {
    name: 'ORDER_KEYWORDS match intent.ts',
    run: (code) => compareLists('ORDER_KEYWORDS', extractArray(code, 'ORDER_KEYWORDS'), ORDER_KEYWORDS),
  },
  {
    name: 'COMPLAINT_KEYWORDS match intent.ts',
    run: (code) =>
      compareLists('COMPLAINT_KEYWORDS', extractArray(code, 'COMPLAINT_KEYWORDS'), COMPLAINT_KEYWORDS),
  },
  {
    name: 'email regex unchanged',
    run: (code) =>
      code.includes('/[\\w.+-]+@[\\w-]+\\.[\\w.-]+/') ? [] : ['email regex not found or changed'],
  },
  {
    name: 'order-number regexes unchanged',
    run: (code) => {
      const diffs: string[] = [];
      if (!code.includes('/order\\s*#?\\s*(\\d{2,8})/')) diffs.push('"order N" regex changed');
      if (!code.includes('/#(\\d{2,8})\\b/')) diffs.push('"#N" regex changed');
      if (!code.includes('/\\b(\\d{2,8})\\b/')) diffs.push('bare-digits regex changed');
      return diffs;
    },
  },
  {
    name: 'cancel-question exclusion still present',
    run: (code) =>
      code.includes("lower.includes('cancel')") ? [] : ['isCancelQuestion check missing or changed'],
  },
  {
    name: 'continuation still outranks fresh classification',
    run: (code) =>
      code.includes('if (isContinuation) intent = pendingIntent')
        ? []
        : ['continuation branch missing or reordered'],
  },
  {
    name: 'canonical question reference intact',
    run: (code) =>
      code.includes("$('Webhook - Chat').item.json.body?.question")
        ? []
        : ['webhook question reference changed — check for the bare $json bug'],
  },
];

function main() {
  const code = getNodeCode();
  let passed = 0;
  const failures: { name: string; diffs: string[] }[] = [];

  for (const check of CHECKS) {
    let diffs: string[];
    try {
      diffs = check.run(code);
    } catch (err: any) {
      diffs = [err.message];
    }
    if (diffs.length === 0) passed++;
    else failures.push({ name: check.name, diffs });
  }

  console.log(`\n${passed}/${CHECKS.length} passed\n`);

  if (failures.length > 0) {
    console.log('DRIFT DETECTED:\n');
    for (const { name, diffs } of failures) {
      console.log(name);
      for (const d of diffs) console.log(`  ${d}`);
      console.log('---');
    }
    console.log('The n8n node and src/lib/intent.ts disagree.');
    console.log('n8n is the source of truth for behaviour: re-export the workflow,');
    console.log('then update intent.ts and its tests to match.\n');
    process.exit(1);
  }
}

try {
  main();
} catch (err: any) {
  console.error('Sync test failed to run:', err.message);
  process.exit(1);
}
