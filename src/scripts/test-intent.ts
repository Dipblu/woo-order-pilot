import { classifyIntent, type PendingState } from '../lib/intent.js';

// Regression suite for intent classification.
//
// These cases document what the classifier ACTUALLY does today, quirks
// included. A failure here means the logic changed, not that the logic is
// wrong. Known-questionable behaviours are tagged QUIRK so nobody "fixes"
// one by accident.

type Expect = {
  intent?: string;
  orderNumber?: string | null;
  email?: string | null;
  phoneLast4?: string | null;
  isContinuation?: boolean;
  question?: string;
};

type TestCase = {
  name: string;
  message: string;
  pending?: PendingState;
  expect: Expect;
};

const NO_PENDING: PendingState = {};

const TEST_CASES: TestCase[] = [
  // --- plain FAQ ---
  { name: 'menu question', message: "What's on the menu?", expect: { intent: 'faq' } },
  { name: 'delivery fee', message: 'How much is the delivery fee?', expect: { intent: 'faq' } },
  { name: 'empty message', message: '', expect: { intent: 'faq', orderNumber: null, email: null } },
  { name: 'whitespace only', message: '   ', expect: { intent: 'faq', question: '' } },

  // --- order status via keywords ---
  { name: 'where is my order', message: 'where is my order?', expect: { intent: 'order_status' } },
  { name: 'track my order', message: 'can you track my delivery', expect: { intent: 'order_status' } },
  { name: 'order status phrase', message: 'order status please', expect: { intent: 'order_status' } },
  // --- "where is order N" without the possessive (gap fixed 2026-09-06) ---
  { name: 'where is order N', message: 'where is order 771', expect: { intent: 'order_status', orderNumber: '771' } },
  { name: 'where is order N with question mark', message: 'where is order 771?', expect: { intent: 'order_status', orderNumber: '771' } },
  { name: 'where is my order N still works', message: 'where is my order 771?', expect: { intent: 'order_status', orderNumber: '771' } },
  { name: 'store location is not an order query', message: 'where is your store located?', expect: { intent: 'faq' } },
  { name: 'where is order N plus cancel intent — exclusion wins', message: 'where is order 771, I want to cancel it', expect: { intent: 'faq' } },
  
  // --- possessive-free order queries (gap fixed 2026-09-08) ---
  { name: 'track order N', message: 'track order 771', expect: { intent: 'order_status', orderNumber: '771' } },
  { name: 'track my delivery still works', message: 'can you track my delivery', expect: { intent: 'order_status' } },
  { name: 'status of order N', message: 'status of order 771', expect: { intent: 'order_status', orderNumber: '771' } },
  { name: 'whats the status of order N', message: 'whats the status of order 771', expect: { intent: 'order_status', orderNumber: '771' } },
  { name: 'what is the status of my order still works', message: 'what is the status of my order?', expect: { intent: 'order_status' } },
  { name: 'has my order shipped still works', message: 'has my order shipped?', expect: { intent: 'order_status' } },
  
  // --- contraction normalisation (2026-09-08) ---
  { name: "where's my order", message: "where's my order?", expect: { intent: 'order_status' } },
  { name: "where's order N", message: "where's order 771", expect: { intent: 'order_status', orderNumber: '771' } },
  { name: "what's the status of order N", message: "what's the status of order 771", expect: { intent: 'order_status', orderNumber: '771' } },
  { name: "hasn't arrived normalises to has not arrived", message: "my order hasn't arrived", expect: { intent: 'complaint' } },
  { name: "didn't arrive normalises", message: "my food didn't arrive", expect: { intent: 'complaint' } },
  { name: "haven't received normalises", message: "I haven't received my order", expect: { intent: 'complaint' } },
  { name: "can't is not mangled into ca not", message: "I can't track my order", expect: { intent: 'order_status' } },
  { name: "won't is not mangled into wo not", message: "the driver won't answer, my order never arrived", expect: { intent: 'complaint' } },
  { name: 'genuine possessive does not break complaint matching', message: "my friend's order never arrived", expect: { intent: 'complaint' } },
  { name: 'cancel exclusion still uses unnormalised text', message: "how can I cancel my order?", expect: { intent: 'faq' } },
  
  // --- the cancel collision (handoff: prime test case for item 9) ---
  {
    name: 'QUIRK cancel question stays faq despite my order keyword',
    message: 'how can I cancel my order?',
    expect: { intent: 'faq' },
  },
  {
    name: 'cancellation complaint now escalates (fixed)',
    message: 'my order was cancelled without warning',
    expect: { intent: 'complaint' },
  },
  { name: 'cancel request: can I cancel', message: 'can I cancel my order', expect: { intent: 'faq' } },
  { name: 'cancel request: want to cancel', message: 'I want to cancel my order', expect: { intent: 'faq' } },
  { name: 'cancellation policy question stays faq', message: 'what is your cancellation policy?', expect: { intent: 'faq' } },
  { name: 'cancel request with an order number stays faq', message: 'cancel order 771', expect: { intent: 'faq', orderNumber: '771' } },
  { name: 'us spelling: canceled complaint escalates', message: 'my order was canceled and nobody told me', expect: { intent: 'complaint' } },
  { name: 'blaming the business escalates', message: 'you cancelled my order for no reason', expect: { intent: 'complaint' } },
  {
    name: 'customer-initiated cancellation is not a complaint',
    message: 'I cancelled my order yesterday, when do I get confirmation?',
    expect: { intent: 'order_status' },
  },
  {
    name: 'cancellation complaint with both details routes to complaint_with_order',
    message: 'my order was cancelled, order 771, hermosodennis2@gmail.com, phone ending 4567',
    expect: { intent: 'complaint_with_order', orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },

  // --- order number extraction ---
  { name: 'order N form', message: 'where is order 771', expect: { orderNumber: '771' } },
  { name: 'order #N form', message: 'where is order #771', expect: { orderNumber: '771' } },
  { name: 'hash N form', message: 'any news on #771', expect: { orderNumber: '771' } },
  {
    name: 'bare digits ignored without an email',
    message: 'where is 771',
    expect: { orderNumber: null },
  },
  {
    name: 'bare digits extracted when an email is present',
    message: '771 hermosodennis2@gmail.com',
    expect: { orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },
  { name: 'single digit too short', message: 'order 7', expect: { orderNumber: null } },

  // --- email extraction ---
  {
    name: 'email lowercased',
    message: 'my email is Hermoso.Dennis+test@Gmail.com',
    expect: { email: 'hermoso.dennis+test@gmail.com' },
  },

  // --- email + order number implies order lookup ---
  {
    name: 'email and order number route to order_status',
    message: 'order 771 and hermosodennis2@gmail.com',
    expect: { intent: 'order_status', orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },

  // --- complaints ---
  { name: 'cold food complaint', message: 'my food arrived cold and I am very upset', expect: { intent: 'complaint' } },
  { name: 'refund request', message: 'I want a refund', expect: { intent: 'complaint' } },
  { name: 'apostrophe variant', message: "my order didn't arrive", expect: { intent: 'complaint' } },
  { name: 'never arrived', message: 'my food never arrived', expect: { intent: 'complaint' } },

  // --- complaint_with_order needs BOTH email and order number ---
  {
    name: 'complaint with both details',
    message: 'order 771 hermosodennis2@gmail.com 09171234567 my food was cold food and late',
    expect: { intent: 'complaint_with_order', orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },
  {
    name: 'complaint with order number only stays complaint',
    message: 'order 771 arrived cold',
    expect: { intent: 'complaint', orderNumber: '771', email: null },
  },
  {
    name: 'complaint with email only stays complaint',
    message: 'hermosodennis2@gmail.com my food arrived cold',
    expect: { intent: 'complaint', orderNumber: null },
  },
  {
    name: 'production miss: order number plus cold-and-late complaint (2026-09-23)',
    message: 'order 771, my food was cold and late',
    expect: { intent: 'complaint', orderNumber: '771', email: null },
  },

  // --- continuation / session state ---
  {
    name: 'continuation merges stored order number',
    message: 'hermosodennis2@gmail.com',
    pending: { pending_intent: 'order_status', pending_order_number: '771', pending_question: 'Where is my order?' },
    expect: {
      intent: 'order_status',
      isContinuation: true,
      orderNumber: '771',
      email: 'hermosodennis2@gmail.com',
      question: 'Where is my order?',
    },
  },
  {
    name: 'continuation merges stored email',
    message: 'order 771',
    pending: { pending_intent: 'order_status', pending_email: 'hermosodennis2@gmail.com' },
    expect: { intent: 'order_status', isContinuation: true, orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },
  {
    name: 'no continuation when the reply supplies no details',
    message: 'actually what are your hours?',
    pending: { pending_intent: 'order_status', pending_order_number: '771' },
    expect: { intent: 'faq', isContinuation: false, orderNumber: null },
  },
  {
    name: 'no continuation when nothing is pending',
    message: 'order 771 hermosodennis2@gmail.com',
    pending: NO_PENDING,
    expect: { isContinuation: false, intent: 'order_status' },
  },
  {
    name: 'QUIRK continuation outranks a fresh complaint',
    message: 'order 771 hermosodennis2@gmail.com and the food was terrible',
    pending: { pending_intent: 'order_status' },
    expect: { intent: 'order_status', isContinuation: true },
  },
  {
    name: 'stored question replaces the message on continuation',
    message: 'order 771',
    pending: { pending_intent: 'order_status', pending_question: 'How long will delivery take?' },
    expect: { question: 'How long will delivery take?' },
  },
  {
    name: 'message kept when pending has no stored question',
    message: 'order 771',
    pending: { pending_intent: 'order_status' },
    expect: { question: 'order 771' },
  },
  // --- item 10: partial replies across turns ---
  {
    name: 'partial reply turn 1 — order number only, nothing stored yet',
    message: 'order 771',
    pending: { pending_intent: 'order_status' },
    expect: { intent: 'order_status', isContinuation: true, orderNumber: '771', email: null },
  },
  {
    name: 'partial reply turn 2 — email arrives, order number from pending',
    message: 'hermosodennis2@gmail.com',
    pending: { pending_intent: 'order_status', pending_order_number: '771' },
    expect: { intent: 'order_status', isContinuation: true, orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },
  {
    name: 'partial reply reversed — email first',
    message: 'hermosodennis2@gmail.com',
    pending: { pending_intent: 'order_status' },
    expect: { intent: 'order_status', isContinuation: true, orderNumber: null, email: 'hermosodennis2@gmail.com' },
  },
  {
    name: 'partial reply reversed — order number second, email from pending',
    message: 'order 771',
    pending: { pending_intent: 'order_status', pending_email: 'hermosodennis2@gmail.com' },
    expect: { intent: 'order_status', isContinuation: true, orderNumber: '771', email: 'hermosodennis2@gmail.com' },
  },

  // --- item 10: follow-ups that must NOT continue ---
  {
    name: 'unrelated follow-up containing digits does not continue',
    message: 'do you deliver to 1771?',
    pending: { pending_intent: 'order_status' },
    expect: { intent: 'faq', isContinuation: false, orderNumber: null },
  },
  {
    name: 'quantity after "order" is not an order number (fixed)',
    message: 'can I order 20 pieces of lumpia?',
    pending: { pending_intent: 'order_status' },
    expect: { intent: 'faq', isContinuation: false, orderNumber: null },
  },
  { name: 'quantity: want to order N', message: 'I want to order 20 lumpia', pending: { pending_intent: 'order_status' }, expect: { orderNumber: null } },
  { name: 'quantity: like to order N pcs', message: 'id like to order 50 pcs', pending: { pending_intent: 'order_status' }, expect: { orderNumber: null } },
  { name: 'quantity: please order N servings', message: 'please order 12 servings', pending: { pending_intent: 'order_status' }, expect: { orderNumber: null } },
  { name: 'quantity: unit follows with no verb cue', message: 'order 20 pieces', pending: { pending_intent: 'order_status' }, expect: { orderNumber: null } },
  { name: 'quantity: would like to order N boxes', message: 'we would like to order 30 boxes', pending: { pending_intent: 'order_status' }, expect: { orderNumber: null } },
  { name: 'explicit hash is trusted even with a unit after it', message: 'order #20 pieces', expect: { orderNumber: '20' } },
  { name: 'bare "order N" with no cue is still an order number', message: 'order 20', expect: { orderNumber: '20' } },
  { name: 'order number survives alongside a quantity mention', message: 'I ordered 20 pieces and order 771 never arrived', expect: { orderNumber: '771', intent: 'complaint' } },
  
  { name: 'order number kept after "my"', message: 'my order 771 is late', expect: { orderNumber: '771' } },
  {
    name: 'single-digit quantity is below the 2-digit floor so it is safe',
    message: 'can I order 3 lumpia?',
    pending: { pending_intent: 'order_status' },
    expect: { intent: 'faq', isContinuation: false, orderNumber: null },
  },
  {
    name: 'quantity phrasing is harmless with no pending intent',
    message: 'can I order 20 pieces of lumpia?',
    expect: { intent: 'faq', isContinuation: false },
  },

  // --- item 10: pending intent variants ---
  {
    name: 'continuation adopts a pending complaint intent',
    message: 'order 771 hermosodennis2@gmail.com',
    pending: { pending_intent: 'complaint' },
    expect: { intent: 'complaint', isContinuation: true },
  },
  {
    name: 'continuation adopts a pending complaint_with_order intent',
    message: 'order 771 hermosodennis2@gmail.com',
    pending: { pending_intent: 'complaint_with_order' },
    expect: { intent: 'complaint_with_order', isContinuation: true },
  },
  {
    name: 'empty-string pending_intent is treated as none',
    message: 'order 771',
    pending: { pending_intent: '' },
    expect: { intent: 'faq', isContinuation: false, orderNumber: '771' },
  },
  {
    name: 'GAP stale pending intent is indistinguishable from a fresh one',
    message: 'order 771',
    pending: { pending_intent: 'order_status', pending_question: 'asked three days ago' },
    expect: { intent: 'order_status', isContinuation: true, question: 'asked three days ago' },
  },

  // --- extraction edge cases ---
  {
    name: 'first email wins when two are present',
    message: 'a@b.com or c@d.com',
    expect: { email: 'a@b.com' },
  },
  {
    name: 'order number with hash plus email',
    message: '#771 hermosodennis2@gmail.com',
    expect: { orderNumber: '771', email: 'hermosodennis2@gmail.com', intent: 'order_status' },
  },
  {
    name: 'eight-digit order number still extracted',
    message: 'order 12345678',
    expect: { orderNumber: '12345678' },
  },
  {
    name: 'nine-digit number truncated to the first eight',
    message: 'order 123456789',
    expect: { orderNumber: '12345678' },
  },

  // --- phone last-4 verification (2026-12-29) ---
  // Only the last 4 digits are ever kept, whatever the customer types.
  {
    name: 'phone: labelled "phone ending"',
    message: 'order 771 hermosodennis2@gmail.com phone ending 4567',
    expect: { intent: 'order_status', orderNumber: '771', email: 'hermosodennis2@gmail.com', phoneLast4: '4567' },
  },
  {
    name: 'phone: "last 4 digits of my phone number is"',
    message: 'order 771 a@b.com last 4 digits of my phone number is 4567',
    expect: { orderNumber: '771', phoneLast4: '4567' },
  },
  {
    name: 'phone: full number is cut down to the last 4',
    message: 'order 771 a@b.com 09171234567',
    expect: { orderNumber: '771', phoneLast4: '4567' },
  },
  {
    name: 'phone: +63 number with spaces',
    message: 'order 771 a@b.com +63 917 123 4567',
    expect: { orderNumber: '771', phoneLast4: '4567' },
  },
  {
    name: 'phone: 0917-123-4567 with dashes',
    message: 'order 771 a@b.com 0917-123-4567',
    expect: { orderNumber: '771', phoneLast4: '4567' },
  },
  {
    name: 'phone: full number never becomes the order number',
    message: 'a@b.com 09171234567',
    expect: { orderNumber: null, phoneLast4: '4567' },
  },
  {
    name: 'phone: bare last number after order number and email',
    message: '771 a@b.com 4567',
    expect: { orderNumber: '771', email: 'a@b.com', phoneLast4: '4567', intent: 'order_status' },
  },
  {
    name: 'phone: comma-separated reply',
    message: '771, a@b.com, 4567',
    expect: { orderNumber: '771', email: 'a@b.com', phoneLast4: '4567' },
  },
  {
    name: 'phone: explicit order word plus bare last number',
    message: 'order 771 a@b.com 4567',
    expect: { orderNumber: '771', phoneLast4: '4567' },
  },
  {
    name: 'phone: label before the order number',
    message: 'phone ending 4567, order 771, a@b.com',
    expect: { orderNumber: '771', email: 'a@b.com', phoneLast4: '4567' },
  },
  {
    name: 'phone: 4-digit order number with labelled phone',
    message: 'order 1234 a@b.com phone 4567',
    expect: { orderNumber: '1234', phoneLast4: '4567' },
  },
  {
    name: 'phone: "phone is down" must not read the order number as a phone',
    message: 'my phone is down, order 1234 a@b.com',
    expect: { orderNumber: '1234', phoneLast4: null },
  },
  {
    name: 'phone: a lone 4-digit order number is not a phone',
    message: 'order 1234',
    expect: { orderNumber: '1234', phoneLast4: null },
  },
  {
    name: 'phone: none given stays null',
    message: 'order 771 a@b.com',
    expect: { intent: 'order_status', orderNumber: '771', phoneLast4: null },
  },
  {
    name: 'phone: bare 4 digits with no pending lookup is just a faq',
    message: '4567',
    expect: { intent: 'faq', phoneLast4: null, isContinuation: false },
  },
  {
    name: 'phone: continuation, customer replies with just the 4 digits',
    message: '4567',
    pending: { pending_intent: 'order_status', pending_order_number: '771', pending_email: 'a@b.com', pending_question: 'where is my order' },
    expect: { isContinuation: true, intent: 'order_status', orderNumber: '771', email: 'a@b.com', phoneLast4: '4567', question: 'where is my order' },
  },
  {
    name: 'phone: continuation, "it\'s 4567."',
    message: "it's 4567.",
    pending: { pending_intent: 'order_status', pending_order_number: '771', pending_email: 'a@b.com' },
    expect: { isContinuation: true, phoneLast4: '4567', orderNumber: '771' },
  },
  {
    name: 'phone: continuation, email plus 4 digits, order number from pending',
    message: 'a@b.com 4567',
    pending: { pending_intent: 'order_status', pending_order_number: '771' },
    expect: { isContinuation: true, orderNumber: '771', email: 'a@b.com', phoneLast4: '4567' },
  },
  {
    name: 'phone: continuation keeps the stored phone when only the email is corrected',
    message: 'c@d.com',
    pending: { pending_intent: 'order_status', pending_order_number: '771', pending_email: 'a@b.com', pending_phone_last4: '4567' },
    expect: { isContinuation: true, email: 'c@d.com', orderNumber: '771', phoneLast4: '4567' },
  },
  {
    name: 'phone: 4 digits with no stored order number are not read as a phone',
    message: '4567',
    pending: { pending_intent: 'order_status' },
    expect: { isContinuation: false, phoneLast4: null },
  },
  {
    name: 'phone: complaint with order, email and phone auto-looks-up the order',
    message: 'my order never arrived, order 771, a@b.com, phone ending 4567',
    expect: { intent: 'complaint_with_order', phoneLast4: '4567' },
  },
  {
    name: 'phone: complaint with order and email but no phone goes to staff as a plain complaint',
    message: 'my order never arrived, order 771, a@b.com',
    expect: { intent: 'complaint', orderNumber: '771', phoneLast4: null },
  },
  {
    name: 'QUIRK phone: a bare 4-digit number BEFORE the order number is read as the order number',
    message: '4567 771 a@b.com',
    expect: { orderNumber: '4567', phoneLast4: null },
  },
];

function check(actual: Record<string, unknown>, expected: Expect): string[] {
  const diffs: string[] = [];
  for (const [key, want] of Object.entries(expected)) {
    const got = actual[key];
    if (got !== want) {
      diffs.push(`${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
  }
  return diffs;
}

function main() {
  let passed = 0;
  const failures: { tc: TestCase; diffs: string[] }[] = [];

  for (const tc of TEST_CASES) {
    const actual = classifyIntent(tc.message, tc.pending ?? NO_PENDING);
    const diffs = check(actual as unknown as Record<string, unknown>, tc.expect);
    if (diffs.length === 0) {
      passed++;
    } else {
      failures.push({ tc, diffs });
    }
  }

  console.log(`\n${passed}/${TEST_CASES.length} passed\n`);

  if (failures.length > 0) {
    console.log('FAILURES:\n');
    for (const { tc, diffs } of failures) {
      console.log(`${tc.name}`);
      console.log(`  Message: "${tc.message}"`);
      for (const d of diffs) console.log(`  ${d}`);
      console.log('---');
    }
    process.exit(1);
  }
}

try {
  main();
} catch (err: any) {
  console.error('Intent test failed to run:', err.message);
  process.exit(1);
}