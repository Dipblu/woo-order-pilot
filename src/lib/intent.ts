// Canonical intent classification logic for Order Pilot.
//
// This is the SOURCE OF TRUTH. The n8n "Classify Intent" Code node is
// generated from it by `npm run gen:intent`, and `npm run test:intent`
// fails if the two have drifted.
//
// Keep this file free of n8n globals ($, $json, item). The n8n-only
// plumbing lives in the generator's wrapper, not here.

export const ORDER_KEYWORDS = [
  'order status',
  'my order',
  'track my',
  'track order',
  'where is my',
  'where is order',
  'has my order',
  'delivery status',
  'status of my order',
  'status of order',
  ];

export const COMPLAINT_KEYWORDS = [
  'refund',
  'complaint',
  'terrible',
  'awful',
  'worst',
  'unacceptable',
  'never arrived',
  'missing item',
  'wrong item',
  'not happy',
  'unhappy',
  'disappointed',
  'compensation',
  'manager',
  'escalate',
  'cold food',
  'arrived cold',
  'was cold',
  'very late',
  'rude',
  'poor service',
  'bad experience',
  'ridiculous',
  'angry',
  'upset',
  'frustrated',
  'damaged',
  'broken',
  'spoiled',
  'horrible',
  'did not arrive',
  'has not arrived',
  'have not received',
  'still waiting',
  'not on time',
  'late delivery',
  'took too long',
  'still not here',
  'wrong order',
  'wrong food',
  'not what i ordered',
  'incorrect order',
  'was cancelled',
  'was canceled',
  'cancelled without',
  'canceled without',
  'you cancelled',
  'you canceled',
];


// Phone verification: ONLY the last 4 digits are ever kept. A full number the
// customer types is cut down to its last 4 here and the rest is thrown away.
//
// A full PH mobile number: 09171234567, +63 917 123 4567, 0917-123-4567.
export const PHONE_FULL = /(?:\+?63|0)\s*9\d{2}[\s-]?\d{3}[\s-]?\d{4}/;
// A labelled "last 4": "last 4 digits 4567", "phone ending in 4567", "mobile 4567".
// Only short filler words may sit between the label and the digits, so
// "my phone is down, order 1234" can never read 1234 as a phone number.
export const PHONE_LABELLED =
  /\b(?:last\s*(?:4|four)|ends?(?:\s+in)?|ending|phone|mobile|cell\w*|contact\s*(?:number|no))(?:[\s:=#.\-]|\b(?:number|num|no|is|are|was|ends?|ending|in|with|digits?|last|four|of|my|the|4)\b)*(\d{4})(?!\d)/i;

export type Intent = 'faq' | 'order_status' | 'complaint' | 'complaint_with_order';

/** Shape of the row returned by the "Load Pending Intent" Postgres node. */
export type PendingState = {
  pending_intent?: string | null;
  pending_order_number?: string | null;
  pending_email?: string | null;
  pending_phone_last4?: string | null;
  pending_question?: string | null;
};

export type Classification = {
  question: string;
  intent: Intent | string;
  orderNumber: string | null;
  email: string | null;
  phoneLast4: string | null;
  isContinuation: boolean;
};

export function classifyIntent(
  rawMessage: string | null | undefined,
  pending: PendingState = {}
): Classification {
  const message = (rawMessage || '').trim();
  const lower = message.toLowerCase();

  const emailMatch = message.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);

  // --- phone: last 4 digits only ---
  // `scrubbed` is the message with any phone number cut out, so its digits are
  // never mistaken for an order number below.
  let scrubbed = message;
  let phoneThisMessage: string | null = null;
  const fullPhone = scrubbed.match(PHONE_FULL);
  if (fullPhone) {
    phoneThisMessage = fullPhone[0].replace(/\D/g, '').slice(-4);
    scrubbed = scrubbed.replace(fullPhone[0], ' ');
  }
  if (!phoneThisMessage) {
    const labelled = scrubbed.match(PHONE_LABELLED);
    if (labelled) {
      phoneThisMessage = labelled[1];
      scrubbed = scrubbed.replace(labelled[0], ' ');
    }
  }

  // "order 771" is an order number. "can I order 20 pieces" is a quantity.
  // Both match /order\s*(\d{2,8})/, so the bare form is rejected when
  // "order" reads as a verb or the digits are followed by a unit. An
  // explicit "order #20" is always trusted.
  const orderWordMatch = lower.match(/order\s*#?\s*(\d{2,8})/);
  let orderPhraseMatch: RegExpMatchArray | null = null;
  if (orderWordMatch) {
    const at = orderWordMatch.index ?? 0;
    const before = lower.slice(0, at);
    const after = lower.slice(at + orderWordMatch[0].length);
    const explicitHash = /order\s*#\s*\d/.test(orderWordMatch[0]);
    const orderIsVerb = /(?:can|could|may|should|want to|wanna|would like to|like to|to|please)\s+(?:i|we|you)?\s*$/.test(
      before
    );
    const unitFollows =
      /^\s*(?:of\b|pcs?\b|pieces?\b|orders?\b|servings?\b|pax\b|plates?\b|bowls?\b|packs?\b|boxes\b|sets?\b|kilos?\b|kgs?\b|grams?\b)/.test(
        after
      );
    if (explicitHash || (!orderIsVerb && !unitFollows)) orderPhraseMatch = orderWordMatch;
  }

  const explicitOrder = orderPhraseMatch || scrubbed.match(/#(\d{2,8})\b/);

  // An unlabelled 4-digit number is read as the phone last 4 in two cases only:
  //  (a) the lookup already holds an order number and this message is just that
  //      one number ("4567", or "me@x.com 4567"), or
  //  (b) it is the LAST of two or more numbers next to an email
  //      ("771 me@x.com 4567").
  let phoneBare: string | null = null;
  const tokens = scrubbed.match(/\b\d{2,8}\b/g) || [];
  const lastToken = tokens[tokens.length - 1];
  if (!phoneThisMessage && lastToken && /^\d{4}$/.test(lastToken)) {
    if (!explicitOrder && pending.pending_order_number && tokens.length === 1) phoneBare = lastToken;
    else if (emailMatch && tokens.length >= 2 && (!explicitOrder || explicitOrder[1] !== lastToken)) phoneBare = lastToken;
  }

  const orderNumMatch =
    explicitOrder ||
    (emailMatch && !(phoneBare && tokens.length === 1) ? scrubbed.match(/\b(\d{2,8})\b/) : null);

  const pendingIntent = pending.pending_intent || null;
  const suppliedDetails = Boolean(emailMatch || orderNumMatch || phoneThisMessage || phoneBare);
  const isContinuation = Boolean(pendingIntent && suppliedDetails);

  const orderNumber =
    (orderNumMatch ? orderNumMatch[1] : null) ||
    (isContinuation ? pending.pending_order_number : null) ||
    null;
  const email =
    (emailMatch ? emailMatch[0].toLowerCase() : null) ||
    (isContinuation ? pending.pending_email : null) ||
    null;
  const phoneLast4 =
    phoneThisMessage ||
    phoneBare ||
    (isContinuation ? pending.pending_phone_last4 : null) ||
    null;

  // "how can I cancel my order?" is a request and must not hit the
  // order-lookup keyword branch. "my order was cancelled" is a report about
  // something that already happened, and should route normally.
    // Contractions are expanded for keyword matching only. `message` and `lower`
  // are untouched: the order-number regexes depend on their exact offsets, and
  // the customer's question is passed downstream verbatim. Mangling a genuine
  // possessive ("my friend's order") is harmless here because the result is only
  // ever used for .includes() lookups.
  const normalized = lower
    .replace(/\bcan't\b/g, 'cannot')
    .replace(/\bwon't\b/g, 'will not')
    .replace(/n't\b/g, ' not')
    .replace(/(\w)'s\b/g, '$1 is');

  const isCancelQuestion = lower.includes('cancel') && !/\bcancell?ed\b/.test(lower);

  const looksLikeOrderQuery = Boolean(email && orderNumber) || (!isCancelQuestion && ORDER_KEYWORDS.some((k) => normalized.includes(k)));
  const looksLikeComplaint = COMPLAINT_KEYWORDS.some((k) => normalized.includes(k));
  
  let intent: Intent | string = 'faq';
  if (isContinuation) intent = pendingIntent as string;
  else if (looksLikeComplaint && email && orderNumber && phoneLast4) intent = 'complaint_with_order';
  else if (looksLikeComplaint) intent = 'complaint';
  else if (looksLikeOrderQuery) intent = 'order_status';

  return {
    question: isContinuation && pending.pending_question ? pending.pending_question : message,
    intent,
    orderNumber,
    email,
    phoneLast4,
    isContinuation,
  };
}
