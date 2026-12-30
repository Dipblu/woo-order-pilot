import { readFileSync } from 'node:fs';

// Offline test of the order-lookup verification, using the REAL node code from
// n8n/order-lookup-workflow.json ("Normalize Input" + "Verify & Build Response")
// with a fake WooCommerce order. Nothing touches the network.
//
//   npx tsx src/scripts/test-lookup-verify.ts

const wf = JSON.parse(readFileSync('n8n/order-lookup-workflow.json', 'utf8'));
const code = (name: string): string => {
  const n = wf.nodes.find((x: any) => x.name === name);
  if (!n?.parameters?.jsCode) throw new Error(`node "${name}" not found`);
  return n.parameters.jsCode;
};

const CFG = { contactEmail: 'help@example.com' };

function lookup(input: Record<string, unknown>, order: Record<string, unknown>) {
  const normalized = new Function('$json', code('Normalize Input'))({ ...input })[0].json;
  const $ = (name: string) => {
    if (name === 'Normalize Input') return { first: () => ({ json: normalized }) };
    if (name === 'Config') return { first: () => ({ json: CFG }) };
    throw new Error(`unexpected node ${name}`);
  };
  return new Function('$', '$json', code('Verify & Build Response'))($, order)[0].json;
}

const ORDER = {
  id: 771, number: '771', status: 'processing', currency: 'PHP', total: '500.00',
  billing: { email: 'Buyer@Example.com', phone: '0917 123 4567', address_1: 'Unit 5B 123 Mabini St', city: 'Muntinlupa', state: '00', postcode: '1770' },
  shipping: { address_1: '' },
  line_items: [{ quantity: 2, name: 'Lechon Kawali' }],
};

const cases: { name: string; input: Record<string, unknown>; order?: Record<string, unknown>; ok: boolean }[] = [
  { name: 'all three match', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '4567' }, ok: true },
  { name: 'email in different case still matches', input: { orderNumber: '771', email: 'BUYER@EXAMPLE.COM', phoneLast4: '4567' }, ok: true },
  { name: 'full phone number is cut to last 4', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '09171234567' }, ok: true },
  { name: 'phone digits typed with a space/dash', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '45-67' }, ok: true },
  { name: 'wrong phone digits', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '9999' }, ok: false },
  { name: 'phone missing', input: { orderNumber: '771', email: 'buyer@example.com' }, ok: false },
  { name: 'phone too short', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '567' }, ok: false },
  { name: 'wrong email', input: { orderNumber: '771', email: 'other@example.com', phoneLast4: '4567' }, ok: false },
  { name: 'order not found (WooCommerce error)', input: { orderNumber: '999', email: 'buyer@example.com', phoneLast4: '4567' }, order: { error: 'not found' }, ok: false },
  { name: 'order has no phone on file', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '4567' }, order: { ...ORDER, billing: { ...ORDER.billing, phone: '' } }, ok: false },
  { name: 'order phone shorter than 4 digits', input: { orderNumber: '771', email: 'buyer@example.com', phoneLast4: '4567' }, order: { ...ORDER, billing: { ...ORDER.billing, phone: '45' } }, ok: false },
];

let passed = 0;
const failures: string[] = [];
const messages = new Set<string>();
for (const c of cases) {
  const out = lookup(c.input, c.order ?? ORDER);
  if (!c.ok) messages.add(out.message);
  const good = out.success === c.ok;
  if (good) passed++;
  else failures.push(`${c.name}: expected success=${c.ok}, got ${out.success}`);
  if (c.ok && /4567|123 4567|Buyer@/i.test(out.message)) failures.push(`${c.name}: reply leaks phone/email`);
  if (c.ok && /5B|123 Mabini/.test(out.message)) failures.push(`${c.name}: reply leaks street number`);
}
if (messages.size !== 1) failures.push(`every failure must give the SAME message, got ${messages.size} different`);

console.log(`\n${passed}/${cases.length} passed\n`);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); process.exit(1); }
console.log('failure replies are identical, success reply leaks no phone/email/street number');
