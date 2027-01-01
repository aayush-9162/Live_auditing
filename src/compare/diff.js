const { namesMatch } = require('../match/name');
const { addressEqual, canonicalAddress } = require('../match/address');
const { expectedDeliveryVia } = require('../match/deliveryVia');

function eqStr(a, b) {
  return String(a || '').toLowerCase().trim() === String(b || '').toLowerCase().trim();
}

function eqAddr(a, b) {
  return addressEqual(a, b);
}

// Like eqStr but treats hyphens, periods, and other punctuation as spaces.
// Useful for city names like "Fuquay-Varina" vs "Fuquay Varina". Words are
// also reduced to their standard short forms, the same as street addresses,
// so "Mt Airy" matches "Mount Airy" and "N Wilkesboro" matches "North
// Wilkesboro".
function eqCity(a, b) {
  const norm = (s) => canonicalAddress(String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' '));
  return norm(a) === norm(b);
}

function eqNum(a, b, tol = 0.01) {
  const x = Number(a) || 0;
  const y = Number(b) || 0;
  // A cent apart is within tolerance, but binary arithmetic makes 2799.01 -
  // 2799 come out a hair over 0.01, so the limit is given that much room.
  return Math.abs(x - y) <= tol + 1e-6;
}

function pushDiff(out, group, field, jsonVal, mssqlVal) {
  out.push({
    group,
    field,
    json: jsonVal,
    mssql: mssqlVal,
  });
}

// RV's email field holds 35 characters, so a longer address is stored cut
// short ("melyssa.phillips@gerbercollision.co"). A full-length RV value that
// the Ticket's address starts with is that address.
const RV_EMAIL_WIDTH = 35;
function emailsAgree(ticket, rv) {
  if (eqStr(ticket, rv)) return true;
  const t = String(ticket || '').toLowerCase().trim();
  const r = String(rv || '').toLowerCase().trim();
  // No email on the Ticket means there is nothing to hold RV to: RV keeps
  // the address from the customer's earlier sales.
  if (!t) return true;
  return r.length >= RV_EMAIL_WIDTH && t.length > r.length && t.startsWith(r);
}

function diffCustomer(a, b, out) {
  // A Ticket written for two people ("Billy Lisenbee" with "Janet Lisenbee"
  // in the second name box) is one RV customer, filed under either of them.
  const nameOk = namesMatch(a.name, b.name) || (Boolean(a.name2) && namesMatch(a.name2, b.name));
  if (!nameOk) pushDiff(out, 'customer', 'name', [a.name, a.name2].filter(Boolean).join(' / '), b.name);
  // A Ticket whose one number is in the home box (the cell left as zeros) has
  // no cell to compare. RV prints such a customer with a "Home:" line only,
  // and that number is read as its cell as well — so RV's cell is then the
  // Ticket's home number, which is no difference at all.
  const cellOk = eqStr(a.cell, b.cell) || (!a.cell && Boolean(a.home) && eqStr(a.home, b.cell));
  if (!cellOk)                     pushDiff(out, 'customer', 'cell', a.cell, b.cell);
  // No home number on the Ticket means there is nothing to hold RV to: RV
  // keeps the one from the customer's earlier sales (same as the email).
  if (a.homeGiven !== false && !eqStr(a.home, b.home)) pushDiff(out, 'customer', 'home', a.home, b.home);
  if (!emailsAgree(a.email, b.email)) pushDiff(out, 'customer', 'email', a.email, b.email);

  diffAddressBlock(a.billing  || {}, b.billing  || {}, 'billing',  out);
  diffAddressBlock(a.delivery || {}, b.delivery || {}, 'delivery', out);
}

function diffAddressBlock(a, b, group, out) {
  // One side may type the unit on the street line ("1308 Old Spartanburg
  // Road, Apt 127") where the other uses the second line for it. The address
  // is the same, so compare the two lines as one before judging them apart.
  const whole = (x) => [x.address, x.address2].filter(Boolean).join(' ');
  // A Ticket street line of exactly 25 characters that is the start of RV's,
  // letter for letter, was cut off at 25 when the customer was brought in:
  // "1420 Old Hendersonville H" for "1420 Old Hendersonville Highway H".
  const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const cutOff = flat(a.address).length === 25 && flat(b.address).length > 25
    && flat(b.address).startsWith(flat(a.address)) && eqAddr(a.address2, b.address2);
  if (!cutOff && !eqAddr(whole(a), whole(b))) {
    if (!eqAddr(a.address, b.address))   pushDiff(out, 'customer', `${group}.address`,  a.address,  b.address);
    if (!eqAddr(a.address2, b.address2)) pushDiff(out, 'customer', `${group}.address2`, a.address2, b.address2);
  }
  // An address still to come ("FORTHCOMING") has no town or ZIP on either
  // side. RV prints the state for it all the same (", NC"), which is RV's own
  // default and not something the Ticket left out.
  if (!a.city && !a.state && !a.zip && !b.city && !b.zip) return;
  if (!eqCity(a.city, b.city))         pushDiff(out, 'customer', `${group}.city`,     a.city,     b.city);
  if (!eqStr(a.state, b.state))        pushDiff(out, 'customer', `${group}.state`,    a.state,    b.state);
  if (!eqStr(a.zip, b.zip))            pushDiff(out, 'customer', `${group}.zip`,      a.zip,      b.zip);
}

function diffDates(a, b, out, notes = {}) {
  if (!eqStr(a.order, b.order)) pushDiff(out, 'dates', 'order', a.order, b.order);
  // Single delivery comparison. Both sides have already collapsed pickup_asap
  // into the literal "ASAP" marker, so pickup-orders match without special
  // casing here.
  if (!deliveryDatesAgree(a, b, notes)) pushDiff(out, 'dates', 'delivery', a.effective, b.effective);
}

// "ASAP" and "today" are the same promise. A customer who collects on the day
// of the sale is written up either way — the Ticket may say pickup on
// 11/25 where RV says ASAP, or the Ticket says ASAP where RV's ASAP carries a
// "Pickup Date - 11/25" remark — so neither is a mismatch.
function deliveryDatesAgree(a, b, notes = {}) {
  if (eqStr(a.effective, b.effective)) return true;
  const asap = (d) => String(d.effective || '').toUpperCase() === 'ASAP';
  const sameDay = (d) => Boolean(d.effective) && eqStr(d.effective, d.order);
  if (asap(a) && (b.wasAsap || sameDay(b))) return true;
  if (asap(b) && sameDay(a)) return true;
  if (asap(a) && noteGivesDelivery(notes.ticket, notes.rv, b.effective)) return true;
  return false;
}

// A Ticket left on "ASAP" can still say when the goods go out, in its note:
//  - the date itself — "Delivery has been scheduled for 12/17/2026" — which
//    is then the date RV has to carry;
//  - or that they ride along with another sale — "deliver with sale 1317350"
//    — where RV says the same of the same sale and carries that sale's date.
function noteGivesDelivery(ticketNote, rvNote, rvDate) {
  const iso = String(rvDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!iso) return false;
  const text = String(ticketNote || '');
  for (const m of text.matchAll(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?\b/g)) {
    const year = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : iso[1];
    if (year === iso[1] && Number(m[1]) === Number(iso[2]) && Number(m[2]) === Number(iso[3])) return true;
  }
  // The date in words: "add this to customers January 22nd delivery",
  // "deliver on the 22nd of January". A year is held to RV's when given.
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  const day = '(\\d{1,2})(?:st|nd|rd|th)?';
  const worded = [
    ...[...text.matchAll(new RegExp(`\\b${month}\\s+${day}\\b(?:,?\\s+(\\d{4})\\b)?`, 'gi'))].map((m) => [m[1], m[2], m[3]]),
    ...[...text.matchAll(new RegExp(`\\b${day}\\s+(?:of\\s+)?${month}(?:,?\\s+(\\d{4})\\b)?`, 'gi'))].map((m) => [m[2], m[1], m[3]]),
  ];
  for (const [mon, d, year] of worded) {
    if (MONTHS.indexOf(mon.toLowerCase()) + 1 === Number(iso[2]) && Number(d) === Number(iso[3])
      && (!year || year === iso[1])) return true;
  }
  // Written loosely on both sides: "deliver with sale 1317350", "Please
  // deliver rug with sale #1313780", "deliver with sale no.1313780".
  const withSale = (s) => [...String(s || '').matchAll(/\bdeliver\w*(?:\s+\w+){0,3}?\s+with\s+(?:sale\s*)?(?:no\.?|number|#)?\s*(\d{6,8})\b/gi)].map((m) => m[1]);
  // The Ticket may put it shorter still — "attatch to 1316240" — where RV has
  // "CLEAR for Delivery with sale 1316240".
  const attachedTo = (s) => [...String(s || '').matchAll(/\b(?:att?a?t?ch\w*|add\w*|combine\w*)(?:\s+\w+){0,3}?\s+(?:to|with)\s+(?:sale\s*)?(?:no\.?|number|#)?\s*(\d{6,8})\b/gi)].map((m) => m[1]);
  const rvSales = withSale(rvNote);
  return withSale(text).concat(attachedTo(text)).some((n) => rvSales.includes(n));
}

function diffTotals(a, b, out, opts = {}) {
  // Subtotal — for No-Tax-Sale tickets, also accept Ticket.subtotal that
  // equals RV.subtotal + RV.tax (RV computed tax but the promo absorbed it
  // into the price, so Ticket's pre-tax subtotal == RV's total).
  let subtotalOk = eqNum(a.subtotal, b.subtotal);
  if (!subtotalOk && opts.noTaxSale) {
    subtotalOk = eqNum(a.subtotal, (Number(b.subtotal) || 0) + (Number(b.tax) || 0));
  }
  if (!subtotalOk) pushDiff(out, 'totals', 'subtotal', a.subtotal, b.subtotal);

  // Skip tax + total checks for No-Tax-Sale tickets — RV may still compute
  // tax but it's expected.
  if (!opts.noTaxSale) {
    if (!eqNum(a.tax, b.tax))             pushDiff(out, 'totals', 'tax', a.tax, b.tax);
    if (!eqNum(a.total, b.total))         pushDiff(out, 'totals', 'total', a.total, b.total);
  }
  // A financed amount is a lender's promise, and RV books it one of two
  // ways. With Synchrony the sale stays open on finance terms and only the
  // cash counts as received. With Snap, RV records the financed amount as
  // received and the sale as paid in full. The Ticket says the same thing in
  // both cases — so much cash, so much financed, terms FIN — so either RV
  // picture agrees with it.
  const financed = Number(a.financed) || 0;
  const cashOnly = eqNum(a.amountPaid, b.amountPaid) && eqNum(a.balanceDue, b.balanceDue);
  const financedAsPaid = financed > 0
    && eqNum((Number(a.amountPaid) || 0) + financed, b.amountPaid)
    && eqNum((Number(a.balanceDue) || 0) - financed, b.balanceDue);
  if (!cashOnly && !financedAsPaid) {
    if (!eqNum(a.amountPaid, b.amountPaid)) pushDiff(out, 'totals', 'amountPaid', a.amountPaid, b.amountPaid);
    if (!eqNum(a.balanceDue, b.balanceDue)) pushDiff(out, 'totals', 'balanceDue', a.balanceDue, b.balanceDue);
  }
  const paidInFullByFinance = financedAsPaid && !cashOnly
    && String(a.terms || '').toUpperCase() === 'FIN' && String(b.terms || '').toUpperCase() === 'PIF';
  // A Ticket with no terms chosen (nothing has been paid yet, so no payment
  // box is filled in) states none for RV to be held to; what was paid and
  // what is owed are compared above either way.
  const noTermsOnTicket = !String(a.terms || '').trim();
  // A Ticket left on COD can say in its note how the balance will be settled
  // — "putting down $583.43 and financing $3000 through synchrony" — and RV
  // books that balance on finance terms. The Ticket as a whole says the same.
  const financedPerNote = String(a.terms || '').trim().toUpperCase() === 'COD' && termsEqual(b.terms, 'FIN')
    && /\bfinanc(?:e|ed|ing)\b[^.]*\bsynchrony\b|\bsynchrony\b[^.]*\bfinanc(?:e|ed|ing)\b/i.test(String(opts.ticketNote || ''));
  if (!noTermsOnTicket && !termsEqual(a.terms, b.terms) && !paidInFullByFinance && !financedPerNote) pushDiff(out, 'totals', 'terms', a.terms, b.terms);
}

// Terms codes that mean the same thing across systems. Add pairs here as
// they come up — e.g. FIN (financing) and GE (general/GE finance) are the
// same on the shop floor.
const TERMS_ALIASES = [
  ['FIN', 'GE'],
];

function termsEqual(a, b) {
  const na = String(a || '').trim().toUpperCase();
  const nb = String(b || '').trim().toUpperCase();
  if (na === nb) return true;
  for (const group of TERMS_ALIASES) {
    if (group.includes(na) && group.includes(nb)) return true;
  }
  return false;
}

// Prefer itemId as the match key. Numeric IDs are zero-padded in MSSQL but
// bare in JSON, so strip leading zeros. Generic *-prefix itemIds are shared
// across distinct products (e.g. *SIGNCASE used for headboard AND footboard),
// so include SKU in the key for those.
function normalizeItemId(id) {
  const v = String(id || '').trim().toLowerCase();
  if (!v) return '';
  return /^\d+$/.test(v) ? v.replace(/^0+/, '') || '0' : v;
}

function itemKey(it) {
  const id = normalizeItemId(it.itemId);
  if (id && !id.startsWith('*')) return `id:${id}`;
  // Star items / itemId-less items: build a signature from sku + cover where
  // all non-alphanumeric is stripped and lowercased. This collapses parsing
  // differences like "B414 84" + "LANDOCKEN" vs "B414" + "84 LANDOCKEN" into
  // the same key "b41484landocken".
  const sig = [it.sku, it.cover].filter(Boolean).join(' ').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (id) return sig ? `${id}|${sig}` : id;
  return sig ? `sig:${sig}` : '';
}

// Soft text match: ignore case, collapse whitespace, ignore inner punctuation.
function softTextEqual(a, b) {
  // 8.5" and 8.5 INCH are the same measurement.
  const norm = (s) => String(s || '').toLowerCase().replace(/(\d)\s*("|''|\bin\b\.?)/g, '$1 inch ')
    .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return na === nb;
  return na === nb || na.includes(nb) || nb.includes(na) || abbreviates(na, nb) || abbreviates(nb, na);
}

// Two hand-typed descriptions of one product. Most of the words of the
// shorter one must turn up in the other, whole or shortened either way
// ("RECLINER" / "REC", "LOVESEAT" / "LS") — so "LAF CHAISE" still differs
// from "RAF CHAISE", where only one word of two agrees.
function sameThingInShorthand(a, b) {
  const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 2);
  const wa = words(a);
  const wb = words(b);
  if (!wa.length || !wb.length) return false;
  const short = (s, l) => s.length >= 2 && s.length <= l.length && s[0] === l[0]
    && (() => { let i = 0; for (const ch of l) if (ch === s[i]) i++; return i === s.length; })();
  const alike = (x, y) => x === y || short(x, y) || short(y, x);
  const [few, many] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  const hits = few.filter((w) => many.some((o) => alike(w, o))).length;
  return hits / few.length >= 0.6;
}

// RV's description holds 35 characters, so a long one is typed in shorthand:
// "LADDER BCK SWI COUNTER HEIGHT CHAIR" for "MAGNOLIA MANOR LADDER BACK SWIVEL
// COUNTER HEIGHT CHAIR". True when every word of `short` is a word of `long`
// or a shortening of one — same first letter, its letters in order — taken
// left to right. Needs three words, so a two-word description can't pass as
// a shortening of something unrelated.
function abbreviates(short, long) {
  const sw = short.split(' ').filter(Boolean);
  const lw = long.split(' ').filter(Boolean);
  if (sw.length < 3 || sw.length > lw.length) return false;
  const shortens = (s, l) => {
    if (s === l) return true;
    if (s.length < 2 || s[0] !== l[0] || s.length > l.length) return false;
    let i = 0;
    for (const ch of l) if (ch === s[i]) i++;
    return i === s.length;
  };
  let at = 0;
  for (const s of sw) {
    while (at < lw.length && !shortens(s, lw[at])) at++;
    if (at >= lw.length) return false;
    at++;
  }
  return true;
}

// Grade may be parsed as "GC" in MSSQL (G is a section/group prefix) while
// JSON has just "c". Treat one as a suffix-or-substring of the other.
function gradeEqual(a, b) {
  const na = String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const nb = String(b || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!na || !nb) return na === nb;
  return na === nb || na.endsWith(nb) || nb.endsWith(na);
}

// Tokenize and normalize a product identifier across one or more fields.
function productBag(...parts) {
  return parts
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .sort();
}

function bagsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function diffItems(jsonItems, mssqlItems, out, link = null) {
  if ((!jsonItems || jsonItems.length === 0) && (!mssqlItems || mssqlItems.length === 0)) return;

  const skipJson  = (link && link.jsonConsumed)  || new Set();
  const skipMssql = (link && link.mssqlConsumed) || new Set();

  const jMap = new Map();
  const mMap = new Map();
  // The same item can be on a side twice — seven recliners in a package and
  // three more sold outside it, on a second ticket for the same sale. RV's
  // lines are already added up per item, so the Ticket's are too: it is the
  // quantity in all that has to agree, not either line on its own.
  const put = (map, k, it) => {
    const prev = map.get(k);
    map.set(k, prev ? { ...prev, qty: (Number(prev.qty) || 0) + (Number(it.qty) || 0) } : it);
  };
  for (const it of jsonItems || []) {
    const k = itemKey(it);
    if (!skipJson.has(k)) put(jMap, k, it);
  }
  for (const it of mssqlItems || []) {
    const k = itemKey(it);
    if (!skipMssql.has(k)) put(mMap, k, it);
  }
  // Units of a line that the Ticket sells inside a set as well (linkSetLines).
  for (const [k, n] of (link && link.setQty) || []) {
    const j = jMap.get(k);
    if (j) jMap.set(k, { ...j, qty: (Number(j.qty) || 0) + n });
  }

  // A generic "*" item id is shared by many products, so those lines are keyed
  // on id + SKU text. When one side spells the product out more fully — the
  // Ticket has "2240-30" with no cover, RV has "2240 30 TORI 1703 26" — the
  // keys differ and each side reports the line missing. Where exactly one
  // unmatched line on the other side continues the same text, they are the
  // same line: pair them and let the field checks report what differs.
  //
  // The same happens when RV writes the line its own way: the Ticket's
  // "4T00-05", grade F, cover PEYNAV is RV's "4T00 05 FK GF PEYNAV". So the
  // leftover lines under one generic id are matched on how much of the
  // Ticket's SKU (the model and piece number) RV's text carries, best first.
  const starOf = (k) => (k.startsWith('*') ? k.split('|')[0] : '');
  const looseJ = [...jMap.keys()].filter((k) => starOf(k) && !mMap.has(k));
  const looseM = [...mMap.keys()].filter((k) => starOf(k) && !jMap.has(k));
  const scored = [];
  for (const kj of looseJ) {
    for (const km of looseM) {
      if (starOf(kj) !== starOf(km)) continue;
      const j = jMap.get(kj);
      const m = mMap.get(km);
      const rvWords = new Set(productBag(m.sku, m.cover, m.grade));
      let skuHits = productBag(j.sku).filter((w) => rvWords.has(w)).length;
      // RV can run the SKU together where the Ticket spaces it: "7127 09BD"
      // is "712709BD". Then no word of it matches, but the text does.
      const skuRun = String(j.sku || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const rvRun = [m.sku, m.cover, m.grade].filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (skuRun.length >= 4 && rvRun.includes(skuRun)) skuHits = Math.max(skuHits, productBag(j.sku).length);
      if (!skuHits) continue;
      const allHits = productBag(j.sku, j.cover, j.grade).filter((w) => rvWords.has(w)).length;
      scored.push({ kj, km, score: skuHits * 10 + allHits });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const usedJ = new Set();
  const usedM = new Set();
  // The pairs made here are passed on, so the screen can show the two lines
  // as one instead of each "(not on this side)".
  const paired = (kj, km) => { if (link) (link.itemPairs = link.itemPairs || []).push({ json: kj, mssql: km }); };
  for (const { kj, km } of scored) {
    if (usedJ.has(kj) || usedM.has(km)) continue;
    usedJ.add(kj);
    usedM.add(km);
    const m = mMap.get(km);
    mMap.delete(km);
    mMap.set(kj, m);
    paired(kj, km);
  }
  // A SKU keyed one character off shares no word with the Ticket's: "F924351"
  // against RV's "F924151". Where a leftover line has exactly one such line
  // under the same generic id, they are the same line — paired so it shows as
  // one line with its SKU marked, not as a line missing on each side.
  const oneOff = (x, y) => x.length >= 5 && x.length === y.length
    && [...x].filter((ch, i) => ch !== y[i]).length === 1;
  const skuText = (it) => String(it.sku || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const kj of looseJ) {
    if (usedJ.has(kj)) continue;
    const near = looseM.filter((km) => !usedM.has(km) && starOf(km) === starOf(kj)
      && oneOff(skuText(jMap.get(kj)), skuText(mMap.get(km))));
    if (near.length !== 1) continue;
    usedJ.add(kj);
    usedM.add(near[0]);
    const m = mMap.get(near[0]);
    mMap.delete(near[0]);
    mMap.set(kj, m);
    paired(kj, near[0]);
  }
  // What is left shares nothing in the SKU. But if a generic id still has one
  // line over on each side, they are the same line keyed in differently — the
  // Ticket's "2920439" (sleeper) against RV's "PC2920438" (sofa). Pair them so
  // it reads as one line whose SKU differs, not a line missing on both sides.
  for (const star of new Set(looseJ.map(starOf))) {
    const restJ = looseJ.filter((k) => starOf(k) === star && !usedJ.has(k));
    const restM = looseM.filter((k) => starOf(k) === star && !usedM.has(k));
    if (restJ.length !== 1 || restM.length !== 1) continue;
    const m = mMap.get(restM[0]);
    mMap.delete(restM[0]);
    mMap.set(restJ[0], m);
    paired(restJ[0], restM[0]);
  }
  // A line the Ticket writes as made-to-order can be a catalogue item on RV:
  // "*LIBECASE", SKU "198-B650124-Gy", against RV's own item 1205692, "LIBE
  // 198 B650124 GY SPACE SAVERS". The ids can never agree, so such a line is
  // paired on what it is — same vendor, same quantity, and the whole of the
  // Ticket's SKU at the start of RV's — and only where one RV line fits.
  const runOf = (...parts) => parts.filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const kj of looseJ) {
    if (mMap.has(kj)) continue;
    const j = jMap.get(kj);
    const sku = runOf(j.sku);
    if (sku.length < 6) continue;
    const fits = [...mMap.keys()].filter((km) => {
      if (!km.startsWith('id:') || jMap.has(km)) return false;
      const m = mMap.get(km);
      return eqStr(j.ven, m.ven) && eqNum(j.qty, m.qty) && runOf(m.sku, m.cover, m.grade).startsWith(sku);
    });
    if (fits.length !== 1) continue;
    const m = mMap.get(fits[0]);
    mMap.delete(fits[0]);
    mMap.set(kj, m);
    paired(kj, fits[0]);
  }

  const seen = new Set();
  for (const [k, j] of jMap) {
    seen.add(k);
    const m = mMap.get(k);
    const label = itemLabel(j);
    if (!m) {
      pushDiff(out, 'items', `missing-in-mssql:${label}`, j, null);
      continue;
    }
    if (!eqNum(j.qty, m.qty))                     pushDiff(out, 'items', `${label}/qty`, j.qty, m.qty);

    // RV prints some lines with no vendor code, only the brand as the first
    // word of the product — "ENGLANDER TITAN STEEL TWIN XL" for a line the
    // Ticket has as vendor SOUT, SKU "ENGLANDER TITAN STEEL TWIN XL". Read
    // naively the brand becomes RV's "vendor" and both vendor and SKU look
    // wrong. When RV's vendor + SKU together are exactly the Ticket's SKU,
    // there was no vendor on the RV line to compare.
    const noVendorOnRv = !eqStr(j.ven, m.ven)
      && bagsEqual(productBag(j.sku, j.cover, j.grade), productBag(m.ven, m.sku, m.cover, m.grade));
    if (noVendorOnRv) {
      if (!softTextEqual(j.description, m.description)) {
        pushDiff(out, 'items', `${label}/description`, j.description, m.description);
      }
      continue;
    }
    if (!eqStr(j.ven, m.ven))                     pushDiff(out, 'items', `${label}/ven`, j.ven, m.ven);

    // The miscellaneous item is one RV stock line reused for anything not in
    // the catalogue. RV prints it as "MISC / MISCELLANEOUS ITEM" and holds
    // what was really sold in the line's remarks, so the Ticket's own words
    // are looked for there instead of comparing SKU and description outright.
    if (isMiscItem(m)) {
      const generic = new Set(['misc', 'miscellaneous', 'item', 'cfc']);
      const have = new Set(productBag(m.sku, m.description));
      const missing = productBag(j.sku, j.cover, j.grade, j.description)
        .filter((w) => !generic.has(w) && !have.has(w));
      if (missing.length) {
        pushDiff(out, 'items', `${label}/description`,
          [j.sku, j.description].filter(Boolean).join(' '), m.description);
      }
      continue;
    }
    // A generic "*" line is free text on both sides, and RV's carries extras
    // the Ticket never has (a frame-kit code, the grade as "GF"). What matters
    // is that everything the Ticket says is there on RV: model, piece, cover,
    // and the grade letter.
    if (normalizeItemId(j.itemId).startsWith('*')) {
      const rvWords = productBag(m.sku, m.cover, m.grade);
      const rvRun = [m.ven, m.sku, m.cover, m.grade].filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
      const onRv = (w) => rvWords.includes(w) || (w.length >= 3 && rvRun.includes(w));
      const gradeOnRv = (g) => rvWords.some((w) => w === g || (w.length === g.length + 1 && w.endsWith(g)));
      // Spaces can fall differently ("OT 1021" / "OT1021"): if the Ticket's
      // text run together sits inside RV's, every word of it is there.
      const ticketRun = [j.sku, j.cover].filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
      const textOnRv = Boolean(ticketRun) && rvRun.includes(ticketRun);
      // RV writes a two-word cover as a six-letter code, three letters from
      // each word: "REMI HAZE" is "REMHAZ". A cover spelled out on the Ticket
      // is on RV if that code is.
      const coverWords = productBag(j.cover).length > 1
        ? String(j.cover || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
        : [];
      const coverCode = coverWords.map((w) => w.slice(0, 3)).join('');
      const coverOnRv = coverCode.length >= 6 && rvWords.includes(coverCode);
      // The SKU alone can be spaced differently too, with RV's own words
      // between it and the cover: "4045 01" + "1703 58/2651 58" against
      // "404501 ARLO 1703 58/2651 58".
      const skuRun = String(j.sku || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const skuOnRv = skuRun.length >= 4 && rvRun.includes(skuRun);
      // What is missing is kept apart by where the Ticket wrote it, so the
      // mismatch can name the one box that is off — the cover "ANQUIALLA"
      // against RV's "ANQUILLA" — and leave a matching SKU and grade alone.
      // RV gives some grades as the price band they fall in: "G7-9" is grades
      // 7 to 9, so the Ticket's grade 8 (or "3r" against "G1-3") is that one.
      const band = [m.sku, m.cover, m.grade].filter(Boolean).join(' ').match(/\bG(\d{1,2})\s*-\s*(\d{1,2})\b/i);
      const gradeInBand = (g) => {
        const n = String(g).match(/^0*(\d{1,2})[a-z]?$/);
        return Boolean(band && n) && Number(n[1]) >= Number(band[1]) && Number(n[1]) <= Number(band[2]);
      };
      // The Ticket's SKU can end in the colour code its cover box spells out:
      // "198-B650124-Gy", cover "GREY". RV has the code, so the colour is
      // there. The code has to be on both SKUs and shorten the word — same
      // first and last letter, its letters in order.
      const shortFor = (s, w) => /^[a-z]{2,}$/.test(s) && s.length < w.length
        && s[0] === w[0] && s[s.length - 1] === w[w.length - 1]
        && (() => { let i = 0; for (const ch of w) if (ch === s[i]) i++; return i === s.length; })();
      const codeOnRv = (w) => productBag(j.sku).some((s) => shortFor(s, w) && rvWords.includes(s));
      const notOnRv = {
        sku:   (textOnRv || skuOnRv)   ? [] : productBag(j.sku).filter((w) => !onRv(w)),
        cover: (textOnRv || coverOnRv) ? [] : productBag(j.cover).filter((w) => !onRv(w) && !codeOnRv(w)),
        grade: productBag(j.grade).filter((g) => !gradeOnRv(g) && !gradeInBand(g)),
      };
      const only = ['sku', 'cover', 'grade'].filter((part) => notOnRv[part].length);
      if (only.length) {
        const rvWhole = [m.sku, m.cover, m.grade].filter(Boolean).join(' ');
        // RV splits its line into boxes its own way, so its side shows the
        // same boxes only when they are filled in, and the whole text if not.
        // A grade alone against a band shows the band: "21" / "G25-27".
        const rvSame = only.every((part) => m[part]) ? only.map((part) => m[part]).join(' ')
          : (only.length === 1 && only[0] === 'grade' && band ? band[0].toUpperCase() : rvWhole);
        pushDiff(out, 'items', `${label}/sku+cover`, only.map((part) => j[part]).join(' '), rvSame);
        out[out.length - 1].only = only;
      }
      // Both descriptions are typed by hand, each in its own shorthand ("LAF
      // PWR RECLINER P3" / "LAF PWR REC W/PWR HDRST & LUMB"), so they are
      // held to saying the same thing rather than the same words.
      // The collection name can sit on either line: the Ticket describes
      // "CAROLINA CROSSING SERVER BLACK" where RV has the product "186B SR4836
      // CAROLINA CROSSING" and the description "SERVER BLACK W/ANT HONEY
      // TOPS". Words of a description already on the other side's product
      // line have been said, so only the rest has to agree.
      const sameDesc = (a, b) => softTextEqual(a, b) || sameThingInShorthand(a, b);
      const plain = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
      // Some of a description is not about the piece at all. RV adds the
      // pillow fabrics ("SOFA P1:REMNAT P2:REMNAT"), which the Ticket holds in
      // boxes of their own; the Ticket spells out the frame kit ("SOFA W/FRAME
      // KIT") that both sides already have as "FK" in the SKU. Without those
      // the two say the same thing: "SOFA".
      const hasFk = rvWords.includes('fk') || productBag(j.sku).includes('fk');
      // RV also adds the finish ("QUEEN SLEEPER FIN:MANHATTAN"), which the
      // Ticket has in a box of its own.
      const core = (text) => {
        let s = String(text || '').replace(/\bP\d\s*:\s*\S+/gi, ' ').replace(/\bPILL\w*\s*:.*$/i, ' ')
          .replace(/\bFIN\s*:\s*\S+/gi, ' ');
        if (hasFk) s = s.replace(/\b(?:w\/\s*|with\s+)?frame\s+kit\b/gi, ' ');
        return s.replace(/\s+/g, ' ').trim();
      };
      // A size given on one side only is extra detail, not a disagreement:
      // "SLEEPER SOFA" and "QUEEN SLEEPER" are the same piece, where "QUEEN
      // SLEEPER" and "FULL SLEEPER" are not.
      const sizeRe = () => /\b(?:cal(?:ifornia)?\s+|eastern\s+)?(?:twin(?:\s+xl)?|full|queen|king)\b/gi;
      const unsized = (text) => text.replace(sizeRe(), ' ').replace(/\s+/g, ' ').trim();
      const descAgrees = () => {
        if (sameDesc(j.description, m.description)) return true;
        const cj = core(j.description);
        const cm = core(m.description);
        if (cj && cm && sameDesc(cj, cm)) return true;
        if (cj && cm && sizeRe().test(cj) !== sizeRe().test(cm)
          && unsized(cj) && unsized(cm) && softTextEqual(unsized(cj), unsized(cm))) return true;
        const onRvLine = new Set(rvWords);
        const onTicketLine = new Set(productBag(j.sku, j.cover, j.grade));
        const jAll = plain(j.description);
        const mAll = plain(m.description);
        const jRest = jAll.filter((w) => !onRvLine.has(w));
        const mRest = mAll.filter((w) => !onTicketLine.has(w));
        // Nothing was said on the other line: the descriptions simply differ.
        if (jRest.length === jAll.length && mRest.length === mAll.length) return false;
        // A description wholly on the other product line leaves nothing over.
        if (!jRest.length || !mRest.length) return true;
        return sameDesc(jRest.join(' '), mRest.join(' '));
      };
      if (!descAgrees()) {
        pushDiff(out, 'items', `${label}/description`, j.description, m.description);
      }
      continue;
    }

    // Treat sku + cover + grade as one bag of tokens per side. JSON may bake
    // the grade into the SKU string (e.g. "9B14 DP 22389 MUSHROOM") while RV
    // breaks it out as a separate column. Compare as multisets so ordering
    // and field-placement differences don't trigger a false mismatch.
    // The vendor code is sometimes typed again in front of the SKU — vendor
    // "CBK", SKU "CBK 43158"; vendor "D&WS", SKU "D&WS 109127 7' BLACK" — where
    // the other side has it once. It is the vendor, already compared above.
    const skuOf = (it) => {
      const ven = String(it.ven || '').trim().toLowerCase();
      const sku = String(it.sku || '').trim();
      return ven && sku.toLowerCase().startsWith(`${ven} `) ? sku.slice(ven.length).trim() : sku;
    };
    const jBag = productBag(skuOf(j), j.cover, j.grade);
    const mBag = productBag(skuOf(m), m.cover, m.grade);
    // Same text with the spaces in different places ("OT 1021" / "OT1021")
    // is the same product code.
    const run = (it) => [skuOf(it), it.cover, it.grade].filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
    // The store's own charges ("CFC HAUL AWAY FEE", item 1231044) are one
    // stock line, already matched on its item id. The Ticket's SKU box for it
    // is filled in loosely — the vendor code repeated in front ("CFC HAUL AWAY
    // FEE"), or just "FEE" with the name in the description — so what the
    // Ticket calls the charge only has to be found in what RV calls it.
    const houseCharge = eqStr(j.ven, 'CFC') && eqStr(m.ven, 'CFC');
    const chargeNamed = houseCharge && (() => {
      const rvWords = new Set(productBag(m.sku, m.cover, m.grade, m.description));
      return productBag(j.sku, j.cover, j.grade).filter((w) => w !== 'cfc').every((w) => rvWords.has(w));
    })();
    if (!chargeNamed && !bagsEqual(jBag, mBag) && run(j) !== run(m)) pushDiff(out, 'items', `${label}/sku+cover`, [j.sku, j.cover, j.grade].filter(Boolean).join(' '), [m.sku, m.cover, m.grade].filter(Boolean).join(' '));
    if (!softTextEqual(j.description, m.description))
                                                  pushDiff(out, 'items', `${label}/description`, j.description, m.description);
    if (m.salePrice !== undefined && !eqNum(j.salePrice, m.salePrice))
                                                  pushDiff(out, 'items', `${label}/salePrice`, j.salePrice, m.salePrice);
    // Extended price is informational only — not diff-compared. RV often
    // stores the after-discount line total while the Ticket shows the
    // pre-discount value, so these routinely differ without being wrong.
    // if (!eqNum(j.extendedPrice, m.extendedPrice)) pushDiff(out, 'items', `${label}/extPrice`, j.extendedPrice, m.extendedPrice);
  }
  for (const [k, m] of mMap) {
    if (!seen.has(k)) pushDiff(out, 'items', `missing-in-json:${itemLabel(m)}`, null, m);
  }
}

function isMiscItem(it) {
  return /^MISC$/i.test(String(it.sku || '').trim())
    || /^MISCELLANEOUS ITEM/i.test(String(it.description || '').trim());
}

function itemLabel(it) {
  if (!it) return '?';
  const id = normalizeItemId(it.itemId);
  const sku = String(it.sku || '').trim();
  if (id && !id.startsWith('*')) return id;
  return id ? `${id} ${sku}`.trim() : sku || '?';
}

// Packages. The Ticket prices a package as a whole and leaves every member
// line at 0; RV prints a roll-up row carrying the same total and allocates it
// across the member lines. Neither side's item rows can be compared on price
// for these, so the package total is what gets audited.
//
// The two sides name packages differently ("bedroom" vs "*PKG1253243"), so
// pair them by how many member items they share, falling back to an equal
// price when membership is unknown.
// A package's item id, without the "*PKG" marker the RV parser adds.
// Empty when RV printed the roll-up with no item number of its own (a package
// put together at the counter prints as plain "*PKG").
function packageBareId(key) {
  // "*PKG1216239#2" is the second print of package 1216239 on one sale: the
  // Ticket sells two of the set on one line, RV prints the package twice.
  const bare = String(key || '').replace(/^\*PKG/i, '').replace(/#\d+$/, '').trim();
  return /^[a-z0-9]+$/i.test(bare) ? normalizeItemId(bare) : '';
}

// Tickets book a package one of two ways:
//
//   (a) one line per component, each priced at 0, with the package total held
//       separately in packageSummary; or
//   (b) a single line whose item id IS the package, priced at the package
//       total, with the components not listed at all.
//
// RV always prints both: a roll-up row plus every component. Style (b) would
// therefore look like five mismatches — a package and three items "missing"
// from the Ticket, and the Ticket's package line "missing" from RV — when in
// fact the two sides agree.
//
// Pair them up here: when a Ticket line's item id matches an RV package, that
// line represents the whole package. Compare it against the package total and
// mark both sides' rows as accounted for so the item diff leaves them alone.
function linkTicketPackageLines(jsonInvoice, mssqlRecord, out) {
  // `jsonIds` / `mssqlIds` keep the raw item ids so the UI can tell which rows
  // are already explained by a package and skip the "(not on this side)"
  // placeholders for them.
  const link = {
    matchedRvPackages: new Set(), jsonConsumed: new Set(), mssqlConsumed: new Set(),
    jsonIds: [], mssqlIds: [],
  };
  const jsonItems = jsonInvoice.items || [];
  const mssqlItems = mssqlRecord.items || [];

  const rvPackages = mssqlRecord.packages || [];
  const pairs = [];                            // { pkg, line, bare, coverage }
  const takenLines = new Set();

  // 1. The Ticket line's item id is the package's own id.
  for (const pkg of rvPackages) {
    const bare = packageBareId(pkg.key);
    if (!bare) continue;
    const line = jsonItems.find((it) => normalizeItemId(it.itemId) === bare);
    if (!line) continue;                       // style (a), or genuinely absent
    // The line is one of several in a Ticket package, and RV's package holds
    // those other lines as well: a stocked set was keyed in as the package and
    // re-priced to cover the lot ("*PKG1209698" at 4,208.54 over a sofa, a
    // loveseat, a recliner, two nightstands and the bed's own two pieces).
    // That is the Ticket's package, paired in diffPackages; the set line is
    // matched to its pieces in linkSetLines.
    if (line.packageKey) {
      const memberIds = new Set((pkg.itemIds || []).map(normalizeItemId));
      const beside = jsonItems.filter((it) => it !== line && it.packageKey === line.packageKey);
      if (beside.some((it) => memberIds.has(normalizeItemId(it.itemId)))) continue;
    }
    pairs.push({ pkg, line, bare });
    takenLines.add(line);
  }

  // 2. RV printed the roll-up with no item number ("*PKG  PACKAGE SALE"), so
  //    there is no id to match on. The Ticket still books the set on one line
  //    under the set's id ("2400 05/40/64 FK HADLIN/BIRSTO, 3 PIECE
  //    SECTIONAL") while RV lists only the pieces ("2400 40 …", "2400 05 …",
  //    "2400 64 …"). Pair such a line with the package whose pieces spell out
  //    its SKU; an equal price is the fallback when RV could not say which
  //    pieces belong to the package.
  const rvItemIds = new Set(mssqlItems.map((it) => normalizeItemId(it.itemId)).filter(Boolean));
  const ticketPackages = jsonInvoice.packages || [];
  const ticketPackageIds = new Set(ticketPackages.flatMap((p) => (p.itemIds || []).map(normalizeItemId)));
  for (const pkg of rvPackages) {
    if (pairs.some((p) => p.pkg === pkg)) continue;
    // The package's lines. Looked up by the package they are marked as part
    // of, because an id alone does not tell made-to-order pieces apart: a
    // three-piece sectional is three lines all under "*CRAFUPH".
    const marked = mssqlItems.filter((it) => it.packageKey && it.packageKey === pkg.key);
    const members = marked.length ? marked : (pkg.itemIds || [])
      .map((id) => mssqlItems.find((it) => normalizeItemId(it.itemId) === normalizeItemId(id)))
      .filter(Boolean);
    // A package the Ticket lists piece by piece is paired up in diffPackages.
    if (members.some((m) => ticketPackageIds.has(normalizeItemId(m.itemId)))) continue;
    if (!members.length && ticketPackages.some((p) => eqNum(p.price, pkg.price))) continue;

    const pieceWords = new Set(productBag(...members.flatMap((m) => [m.ven, m.sku, m.cover, m.grade])));
    // RV's own text can run words together ("B697 31PORTER RUSTIC BROWN"),
    // so a word also counts when it sits inside the pieces' text as a whole.
    const pieceRun = members.flatMap((m) => [m.ven, m.sku, m.cover, m.grade]).filter(Boolean)
      .join('').toLowerCase().replace(/[^a-z0-9]/g, '');
    // A sectional is ordered under one code for the whole group, the series
    // number with a layout on the end: "PC48504S2" for the pieces
    // "PC4850416", "PC4850434" and "PC4850449". Such a word is spelled out by
    // the pieces when all of them start with it, less its last two characters.
    const pieceCodes = members.map((m) => productBag(m.sku).length
      ? String(m.sku).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] : '');
    const seriesOfPieces = (w) => w.length >= 7 && /\d/.test(w) && members.length >= 2
      && pieceCodes.every((code) => code.startsWith(w.slice(0, -2)));
    const inPieces = (w) => pieceWords.has(w) || (w.length >= 3 && pieceRun.includes(w)) || seriesOfPieces(w);
    let best = null;
    for (const line of jsonItems) {
      if (takenLines.has(line) || line.packageKey) continue;
      const id = normalizeItemId(line.itemId);
      // RV sells it as an ordinary line. A generic "*" id is shared by every
      // made-to-order line of the brand, so there it has to be the same
      // product, not just the same id.
      const soldAsIs = id.startsWith('*')
        ? mssqlItems.some((m) => itemKey(m) === itemKey(line))
        : rvItemIds.has(id);
      if (id && soldAsIs) continue;
      const words = skuAlternatives(line.sku).concat(productBag(line.cover, line.grade).map((w) => ({ words: [w] })));
      const coverage = (words.length && pieceWords.size)
        ? words.filter((a) => a.words.some(inPieces)).length / words.length
        : 0;
      const priceOk = eqNum(line.extendedPrice, pkg.price);
      if (coverage < 0.6 && !priceOk) continue;
      const score = coverage + (priceOk ? 1 : 0);
      if (!best || score > best.score) best = { line, coverage, score };
    }
    if (!best) continue;
    pairs.push({ pkg, line: best.line, bare: '', coverage: best.coverage, members });
    takenLines.add(best.line);
  }

  // RV printed a package more than once: that many of the set have to be on
  // the Ticket's line.
  const counted = new Set();
  for (const { pkg, line, bare } of pairs) {
    if (!bare || counted.has(line)) continue;
    counted.add(line);
    const copies = pairs.filter((p) => p.line === line && p.bare === bare).length;
    if (copies > 1 && !eqNum(line.qty, copies)) {
      pushDiff(out, 'packages', `${pkg.label || pkg.key}/qty`, line.qty, copies);
      pkg.hasDiff = true;
    }
  }

  for (const { pkg, line, bare, coverage, members } of pairs) {
    link.matchedRvPackages.add(pkg.key);
    link.jsonConsumed.add(itemKey(line));
    link.jsonIds.push(String(line.itemId));
    const pieces = members || (pkg.itemIds || [])
      .map((id) => mssqlItems.find((it) => normalizeItemId(it.itemId) === normalizeItemId(id)))
      .filter(Boolean);
    for (const member of pieces) {
      link.mssqlConsumed.add(itemKey(member));
      link.mssqlIds.push(String(member.itemId));
    }

    const label = pkg.label || pkg.key;
    // The line carries the package total. If it came through at 0 the Ticket
    // is holding the price in packageSummary instead, so use that.
    let ticketPrice = Number(line.extendedPrice) || 0;
    if (!ticketPrice && (jsonInvoice.packages || []).length === 1) {
      ticketPrice = Number(jsonInvoice.packages[0].price) || 0;
    }

    // Show the package on the Ticket card too, so both sides read the same.
    // Carry the line's own detail onto it — this is the only place the Ticket
    // describes the product, and the line itself is kept out of the item list
    // so it isn't shown twice.
    let derived = bare
      ? ((jsonInvoice.packages || []).find((p) => packageBareId(p.key) === bare) || null)
      : null;
    if (!derived) {
      derived = {
        key: normalizeItemId(line.itemId),
        label: [line.ven, line.sku].filter(Boolean).join(' ') || String(line.itemId),
        price: ticketPrice,
        itemIds: [],
        bookedAsSingleLine: true,
        itemId: String(line.itemId || '').trim(),
        qty: line.qty,
        ven: line.ven,
        sku: line.sku,
        description: line.description,
        salePrice: line.salePrice,
      };
      jsonInvoice.packages = (jsonInvoice.packages || []).concat([derived]);
    }

    // Flag both sides' entries directly. Matching them up in the UI by label
    // is not safe — the two systems spell the same product differently (RV
    // collapses the double space in "B697 58/56/97  PORTER RUSTIC"), which
    // would hide a real mismatch in the default view.
    const markDiff = () => { pkg.hasDiff = true; derived.hasDiff = true; };

    if (!eqNum(ticketPrice, pkg.price)) {
      pushDiff(out, 'packages', `${label}/price`, ticketPrice, pkg.price);
      markDiff();
    }
    if (bare) {
      const jBag = productBag(line.sku, line.cover, line.grade, line.ven);
      const mBag = productBag(pkg.label);
      if (jBag.length && mBag.length && !bagsEqual(jBag, mBag)) {
        pushDiff(out, 'packages', `${label}/sku`,
          [line.ven, line.sku, line.cover].filter(Boolean).join(' '), pkg.label);
        markDiff();
      }
    } else if (coverage >= 0.6) {
      // The set's SKU names its pieces ("F934114/31P/32P") and RV has the
      // same number of lines. If one named piece is not among them and one
      // RV line is not among those named, RV has a different piece in its
      // place — "F904114" where the Ticket says "F934114".
      const parts = skuAlternatives(line.sku).filter((a) => a.fromSlash);
      const has = (m, part) => {
        const words = productBag(m.sku, m.cover, m.grade);
        const text = [m.sku, m.cover, m.grade].filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
        return part.words.some((w) => words.includes(w) || (w.length >= 3 && text.includes(w)));
      };
      if (parts.length >= 2 && parts.length === pieces.length) {
        const notOnRv = parts.filter((part) => !pieces.some((m) => has(m, part)));
        const notNamed = pieces.filter((m) => !parts.some((part) => has(m, part)));
        if (notOnRv.length && notOnRv.length === notNamed.length) {
          pushDiff(out, 'packages', `${label}/sku`,
            notOnRv.map((part) => part.words[part.words.length - 1].toUpperCase()).join(', '),
            notNamed.map((m) => [m.sku, m.description].filter(Boolean).join(' — ')).join(', '));
          markDiff();
        }
      }
    } else {
      // Paired on price alone: RV's label is only "PACKAGE SALE", so the
      // pieces are the only product text there is to hold the line against.
      // (Each piece as it is, not looked up by id: made-to-order pieces all
      // share one generic id and would read as the first one three times.)
      const pieceText = pieces
        .map((m) => [m.ven, m.sku].filter(Boolean).join(' '))
        .join(' + ');
      if (pieceText) {
        pushDiff(out, 'packages', `${label}/sku`,
          [line.ven, line.sku, line.cover].filter(Boolean).join(' '), pieceText);
        markDiff();
      }
    }
  }
  return link;
}

// The pieces a set's SKU names. "B128 74/98/77" lists three piece numbers in
// full. "2579966/77/67" and "224062/42" write only the first in full and the
// rest as the digits that change: 2579966, 2579977, 2579967. Each word of the
// SKU comes back as the ways it may appear on a piece — a slash part as
// written and, when it is shorter than the first, spliced onto the first.
//
// A number in brackets straight after a piece is how many of it the set
// holds: "732 T6078/P6078/C6501S(6)" is a table top, a base and six chairs.
// That comes back as the piece's `count` (1 when nothing is written).
function skuAlternatives(sku) {
  const out = [];
  // "(6)" is lifted out of the text before it is split into words, so it is
  // read as a count and not as a word "6" of the SKU.
  const text = String(sku || '').toLowerCase().replace(/([a-z0-9])\s?\((\d{1,2})\)/g, '$1#$2');
  let afterSlash = false;
  for (const token of text.split(/[^a-z0-9/#]+/).filter(Boolean)) {
    if (!token.includes('/')) {
      // A counted piece straight after a slash group belongs to the set, under
      // a model of its own — the last thing the group named: "186B
      // P4242/T4242/186 C1000S(2)" is a base and a top from series 186B and
      // two chairs "186 C1000S". That piece comes back with its `model`.
      const last = out[out.length - 1];
      if (afterSlash && token.includes('#') && last && last.fromSlash) {
        const [name, count] = token.split('#');
        out.pop();
        out.push({ words: [name], fromSlash: true, count: Math.max(1, Number(count) || 1), model: last.words[0] });
        afterSlash = false;
        continue;
      }
      afterSlash = false;
      // Outside a slash group the bracketed number stays an ordinary word.
      for (const word of token.split('#').filter(Boolean)) out.push({ words: [word], fromSlash: false });
      continue;
    }
    afterSlash = true;
    const parts = token.split('/').map((p) => {
      const [name, count] = p.split('#');
      return { name, count: Math.max(1, Number(count) || 1) };
    }).filter((p) => p.name);
    parts.forEach((part, i) => {
      const first = parts[0].name;
      const words = [part.name];
      if (i && part.name.length < first.length) words.push(first.slice(0, first.length - part.name.length) + part.name);
      // Or only the letters in front carry over: "BR21F/21H/90" is BR21F,
      // BR21H and BR90.
      const letters = (first.match(/^[a-z]+(?=\d)/) || [''])[0];
      if (i && letters && /^\d/.test(part.name) && !words.includes(letters + part.name)) words.push(letters + part.name);
      out.push({ words, fromSlash: true, count: part.count });
    });
  }
  return out;
}

// A furniture set the Ticket sells under one id and RV sells piece by piece.
//
// The Ticket line reads "B128 74/98/77 HUEY VINEYARD — BLACK QUEEN SLEIGH
// BED" under the set's own item id; RV has no such item, only the footboard
// "B128 74 …", headboard "B128 77 …" and rails "B128 98 …". Left alone that
// is one line missing from RV and three missing from the Ticket, on a sale
// where the two sides agree.
//
// A set is recognised by the slash group in its SKU. Its pieces are the RV
// lines the Ticket doesn't have, from the same vendor and model, each carrying
// one of the numbers in that group.
function linkSetLines(jsonInvoice, mssqlRecord, link) {
  const jsonItems = jsonInvoice.items || [];
  const mssqlItems = mssqlRecord.items || [];
  const ticketIds = new Set(jsonItems.map((it) => normalizeItemId(it.itemId)).filter(Boolean));
  const rvIds = new Set(mssqlItems.map((it) => normalizeItemId(it.itemId)).filter(Boolean));
  const words = (s) => String(s || '').toLowerCase().split(/[^a-z0-9/]+/).filter(Boolean);
  link.setPieces = link.setPieces || new Map();

  for (const line of jsonItems) {
    const id = normalizeItemId(line.itemId);
    if (!id || id.startsWith('*') || rvIds.has(id)) continue;       // RV sells it as it stands
    if (link.jsonConsumed.has(itemKey(line))) continue;

    const skuWords = words(line.sku);
    const alts = skuAlternatives(line.sku);
    const parts = alts.filter((a) => a.fromSlash);
    const model = skuWords.find((w) => !w.includes('/'));
    if (parts.length < 2 || !model) continue;

    const pieces = mssqlItems.filter((m) => {
      const mid = normalizeItemId(m.itemId);
      if (!mid || ticketIds.has(mid) || link.mssqlConsumed.has(itemKey(m))) return false;
      if (!eqStr(m.ven, line.ven)) return false;
      const mw = productBag(m.sku, m.cover, m.grade);
      return parts.some((p) => mw.includes(p.model || model) && p.words.some((w) => mw.includes(w)));
    });

    // A piece of the set the Ticket also sells on a line of its own: a table
    // with six chairs, "PCD581 26B/26T/01(6)", and two more chairs "PCD581
    // 01". RV has the one chair item for all eight, so the set's six are
    // counted in with the Ticket's own two. Only where RV has more than the
    // Ticket's own line — otherwise the line is compared as it stands.
    const names = (it, part) => {
      const bag = productBag(it.sku, it.cover, it.grade);
      return bag.includes(part.model || model) && part.words.some((w) => bag.includes(w));
    };
    const qtyOf = (items, k) => items.filter((it) => itemKey(it) === k)
      .reduce((n, it) => n + (Number(it.qty) || 0), 0);
    const shared = [];
    for (const part of parts) {
      if (pieces.some((m) => names(m, part))) continue;
      const own = jsonItems.find((j) => j !== line && eqStr(j.ven, line.ven)
        && rvIds.has(normalizeItemId(j.itemId)) && names(j, part));
      if (!own) continue;
      const k = itemKey(own);
      if (qtyOf(mssqlItems, k) <= qtyOf(jsonItems, k)) continue;
      shared.push({ part, k });
    }
    // Two pieces make a set. One of them may be such a shared line: "D310
    // 15/01", a drop-leaf table with two chairs, on a ticket that sells two
    // more of the chairs — RV then has only the table as a line of its own.
    if (!pieces.length || pieces.length + shared.length < 2) continue;

    // Most of what the Ticket calls the set must be spelled out by the pieces.
    const pieceWords = new Set(productBag(...pieces.flatMap((m) => [m.sku, m.cover, m.grade])));
    const want = alts.concat(productBag(line.cover, line.grade).map((w) => ({ words: [w] })));
    const sharedParts = new Set(shared.map((s) => s.part));
    const covered = want.filter((a) => sharedParts.has(a) || a.words.some((w) => pieceWords.has(w))).length / want.length;
    if (covered < 0.6) continue;

    link.jsonConsumed.add(itemKey(line));
    link.jsonIds.push(String(line.itemId));
    for (const m of pieces) {
      link.mssqlConsumed.add(itemKey(m));
      link.mssqlIds.push(String(m.itemId));
    }
    link.setPieces.set(id, pieces.map((m) => normalizeItemId(m.itemId)));

    // How many of a shared piece the set holds: the number in brackets in the
    // SKU ("01(6)") or, where the SKU gives none, the one in the description
    // ("DROP LEAF TABLE W/2 SIDE CHAIRS") when only one piece is shared.
    link.setQty = link.setQty || new Map();
    const described = Number((String(line.description || '').match(/\bW\/\s*(\d{1,2})\b/i) || [])[1]) || 0;
    for (const { part, k } of shared) {
      const count = part.count > 1 ? part.count : ((shared.length === 1 && described) || 1);
      link.setQty.set(k, (link.setQty.get(k) || 0) + count * (Number(line.qty) || 1));
    }
  }
}

// A bed the Ticket sells whole on a made-to-order line, and RV sells as its
// pieces.
//
// A complete bed is ordered under the series number with "B" and a number on
// the end: "B2640B8", FULL PANEL BED. RV has no such line, only the footboard
// "B2640 84 …", the rails "B2640 86 …" and the headboard "B2640 87 …", all
// under the same generic id. Left alone that is the bed missing from RV and
// three lines missing from the Ticket.
//
// The pieces are RV's lines of that id and vendor whose SKU starts with the
// series, in the Ticket's cover and quantity. The Ticket's size (FULL, QUEEN)
// is still held against them.
function linkBedLines(jsonInvoice, mssqlRecord, link, out) {
  const jsonItems = jsonInvoice.items || [];
  const mssqlItems = mssqlRecord.items || [];
  const ticketKeys = new Set(jsonItems.map(itemKey));
  const rvKeys = new Set(mssqlItems.map(itemKey));
  const run = (...parts) => parts.filter(Boolean).join('').toLowerCase().replace(/[^a-z0-9]/g, '');
  const sizes = (text) => String(text || '').toLowerCase().match(/\b(?:twin|full|queen|king)\b/g) || [];
  link.pieceKeys = link.pieceKeys || [];

  for (const line of jsonItems) {
    const id = normalizeItemId(line.itemId);
    const key = itemKey(line);
    if (!id.startsWith('*') || rvKeys.has(key) || link.jsonConsumed.has(key)) continue;
    const bed = run(line.sku).match(/^([a-z]{1,3}\d{3,5})b\d{1,2}$/);
    if (!bed) continue;

    const coverWords = productBag(line.cover).filter((w) => w.length >= 3);
    const pieces = mssqlItems.filter((m) => {
      const k = itemKey(m);
      if (normalizeItemId(m.itemId) !== id || ticketKeys.has(k) || link.mssqlConsumed.has(k)) return false;
      if (!eqStr(m.ven, line.ven) || !eqNum(m.qty, line.qty)) return false;
      if (String(m.sku || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] !== bed[1]) return false;
      const text = run(m.sku, m.cover, m.grade);
      return coverWords.every((w) => text.includes(w));
    });
    if (pieces.length < 2) continue;

    link.jsonConsumed.add(key);
    link.pieceKeys.push(key);
    for (const m of pieces) {
      link.mssqlConsumed.add(itemKey(m));
      link.pieceKeys.push(itemKey(m));
    }

    const want = sizes(line.description);
    const got = pieces.flatMap((m) => sizes(m.description));
    if (want.length && got.length && !want.some((s) => got.includes(s))) {
      pushDiff(out, 'items', `${itemLabel(line)}/description`, line.description,
        pieces.map((m) => m.description).filter(Boolean).join(' + '));
    }
  }
}

function diffPackages(jsonPackages, mssqlPackages, out, link = null, mssqlItems = []) {
  const a = (jsonPackages || []).filter((p) => !p.bookedAsSingleLine);
  const b = (mssqlPackages || []).filter((p) => !(link && link.matchedRvPackages.has(p.key)));
  if (!a.length && !b.length) return;

  // A set inside a package stands for its pieces when membership is compared.
  const setPieces = (link && link.setPieces) || new Map();
  const ids = (pkg) => new Set((pkg.itemIds || []).map(normalizeItemId).filter(Boolean)
    .flatMap((id) => setPieces.get(id) || [id]));
  const overlap = (x, y) => {
    const sy = ids(y);
    let n = 0;
    for (const id of ids(x)) if (sy.has(id)) n++;
    return n;
  };

  const takenB = new Set();
  for (const pkg of a) {
    let best = -1;
    let bestScore = 0;
    b.forEach((cand, i) => {
      if (takenB.has(i)) return;
      const score = overlap(pkg, cand);
      if (score > bestScore) { bestScore = score; best = i; }
    });
    // No shared members (RV couldn't resolve membership) — fall back to price.
    if (best < 0) {
      best = b.findIndex((cand, i) => !takenB.has(i) && eqNum(cand.price, pkg.price));
    }
    // Still nothing, and exactly one package each side — they must be the pair.
    if (best < 0 && a.length === 1 && b.length === 1 && !takenB.has(0)) best = 0;

    const label = pkg.label || pkg.key || 'package';
    if (best < 0) {
      // RV does not always book a package as one: the same lines can be on
      // the sale as ordinary items, each carrying its share of the price
      // (two chairs at 699.00 for a 1,398.00 package). If every line of the
      // Ticket's package is there, the package is audited on what they add
      // up to.
      const want = [...ids(pkg)];
      const lines = want.map((id) => (mssqlItems || [])
        .find((m) => normalizeItemId(m.itemId) === id && !m.packageKey));
      if (want.length && lines.every(Boolean)) {
        const sum = lines.reduce((a, m) => a + (Number(m.extendedPrice) || 0), 0);
        if (!eqNum(sum, pkg.price)) {
          pushDiff(out, 'packages', `${label}/price`, pkg.price, Math.round(sum * 100) / 100);
          pkg.hasDiff = true;
        }
        continue;
      }
      pushDiff(out, 'packages', `missing-in-mssql:${label}`, pkg, null);
      pkg.hasDiff = true;
      continue;
    }
    takenB.add(best);
    const match = b[best];
    const markDiff = () => { pkg.hasDiff = true; match.hasDiff = true; };
    if (!eqNum(pkg.price, match.price)) {
      pushDiff(out, 'packages', `${label}/price`, pkg.price, match.price);
      markDiff();
    }
    if (pkg.itemIds && match.itemIds && match.itemIds.length) {
      // RV works out a package's lines from the prices that add up to it, so
      // a line the Ticket put in the package at no charge can't show as one
      // of them. If RV has that line on the sale at 0.00, it is accounted for.
      const freeOnRv = (id) => (mssqlItems || []).some((m) => normalizeItemId(m.itemId) === id
        && !m.packageKey && !(Number(m.extendedPrice) || 0));
      const missing = [...ids(pkg)].filter((id) => !ids(match).has(id) && !freeOnRv(id));
      const extra   = [...ids(match)].filter((id) => !ids(pkg).has(id));
      if (missing.length || extra.length) {
        pushDiff(out, 'packages', `${label}/items`,
          (pkg.itemIds || []).join(', '), (match.itemIds || []).join(', '));
        markDiff();
      }
    }
  }

  b.forEach((pkg, i) => {
    if (takenB.has(i)) return;
    pushDiff(out, 'packages', `missing-in-json:${pkg.label || pkg.key || 'package'}`, null, pkg);
    pkg.hasDiff = true;
  });
}

function diffDeliveryVia(jsonInvoice, mssqlRecord, out) {
  const expected = expectedDeliveryVia({
    state: (jsonInvoice.customer.delivery && jsonInvoice.customer.delivery.state) || jsonInvoice.customer.state,
    orderDate: jsonInvoice.dates.order,
    deliveryDate: jsonInvoice.dates.delivery || jsonInvoice.dates.pickup,
    isPickup: jsonInvoice.dates.isPickup,
  });
  if (expected === null) return; // pickup orders: rule doesn't apply
  const actual = String(mssqlRecord.deliveryVia || '').trim().toUpperCase();
  // "Please see detail items" is RV saying the route is set line by line, so
  // there is no single route on the sale to hold to the rule.
  if (/SEE DETAIL ITEMS/.test(actual)) return;
  if (actual !== expected) {
    pushDiff(out, 'dates', 'deliveryVia', expected, actual || '(none)');
  }
}

function diffFees(jsonInvoice, mssqlRecord, out) {
  const a = jsonInvoice.fees || {};
  const b = mssqlRecord.fees || {};
  // For pickup orders, RV often carries an incidental "CFC DELIVERY/SETUP"
  // line (setup/handling) and the Ticket's deliveryCharge field is often
  // stale from before the order was switched to pickup. Skip the delivery
  // comparison entirely in that case.
  const isPickup = jsonInvoice.dates && jsonInvoice.dates.isPickup;
  if (!isPickup && !eqNum(a.deliveryCharge, b.deliveryCharge)) {
    pushDiff(out, 'totals', 'fees.deliveryCharge', a.deliveryCharge, b.deliveryCharge);
  }
  if (!eqNum(a.carePlanCharge, b.carePlanCharge)) {
    pushDiff(out, 'totals', 'fees.carePlanCharge', a.carePlanCharge, b.carePlanCharge);
  }
}

// Transfers to the warehouse.
//
// Deliveries go out from the warehouse (location 999). A line that is being
// delivered but was picked from a store floor — 001 is Arden (the Ticket's
// "S1"), 002 Waynesville ("S2") — therefore has to be moved to 999 first, and
// RV shows that as a "T" against the line's location ("001 R1B00 T"). A store
// line on a delivery with no "T" has not been set up to transfer.
//
// Nothing to check on a pickup: the customer collects it where it stands.
const WAREHOUSE_LOC = '999';
const STORE_NAMES = { '001': 'S1', '002': 'S2' };
function isStoreLoc(loc) {
  const code = String(loc || '').trim();
  return /^\d{3}$/.test(code) && code !== WAREHOUSE_LOC && (code in STORE_NAMES || code.startsWith('00'));
}

function isDeliverySale(jsonInvoice, mssqlRecord) {
  const via = String(mssqlRecord.deliveryVia || '').trim().toUpperCase();
  if (/^D\d?$/.test(via)) return true;
  if (/^P\d?$/.test(via)) return false;
  // RV's route is not a plain code ("PLEASE SEE DETAIL ITEMS"): go by what
  // the Ticket was written as.
  const dates = jsonInvoice.dates || {};
  return !dates.isPickup && /^delivery/i.test(String(dates.deliveryOption || ''));
}

// Returns what was found, for the summary on screen: whether the sale was
// looked at at all (it is a delivery), and every store line with whether it
// carries the mark — so a clean result can be told from "not checked", and
// "nothing needed a transfer" from "two lines needed one and both have it".
function diffTransfers(jsonInvoice, mssqlRecord, out) {
  if (!isDeliverySale(jsonInvoice, mssqlRecord)) return { checked: false, lines: [] };
  const ticketLoc = new Map((jsonInvoice.items || []).map((it) => [normalizeItemId(it.itemId), it.loc]));
  // A line the Ticket has as "Took With" left the store with the customer.
  // It is not going on the truck, so it stays at the store location with no
  // "T" — on a sale whose other lines are delivered and do need one. Only as
  // many units as the Ticket says were taken are let off.
  const takenQty = new Map();
  for (const it of jsonInvoice.items || []) {
    if (!it.tookWith) continue;
    const id = normalizeItemId(it.itemId);
    takenQty.set(id, (takenQty.get(id) || 0) + (Number(it.qty) || 0));
  }
  const lines = [];
  for (const m of mssqlRecord.items || []) {
    const id = normalizeItemId(m.itemId);
    const atStore = (m.locRows || []).filter((r) => Number(r.qty) > 0 && isStoreLoc(r.loc));
    let taken = takenQty.get(id) || 0;
    const missing = [];
    for (const r of atStore) {
      const tookWith = !r.transfer && taken >= (Number(r.qty) || 0) && taken > 0;
      if (tookWith) taken -= Number(r.qty) || 0;
      else if (!r.transfer) missing.push(r);
      r.tookWith = tookWith;
      lines.push({
        itemId: m.itemId,
        product: [m.ven, m.sku].filter(Boolean).join(' '),
        qty: Number(r.qty) || 0,
        place: String(r.detail || r.loc).replace(/\s+T$/, '').trim(),
        marked: Boolean(r.transfer),
        tookWith,
      });
    }
    if (!missing.length) continue;
    for (const r of missing) r.transferMissing = true;
    const places = [...new Set(missing.map((r) => String(r.detail || r.loc).trim()))];
    const stores = [...new Set(missing.map((r) => STORE_NAMES[r.loc] || r.loc))].join(', ');
    const picked = ticketLoc.get(normalizeItemId(m.itemId));
    pushDiff(out, 'items', `${itemLabel(m)}/transfer`,
      `delivery from store ${picked && picked !== stores ? `${stores} (Ticket: ${picked})` : stores} — needs T (transfer to ${WAREHOUSE_LOC})`,
      `${places.join(', ')} — no T`);
  }
  return { checked: true, lines };
}

// Lines left at "NO LOC ASSGN".
//
// A line RV is shipping has to say where it is picked from — "999 42000",
// "001 R1C00 T". Where RV prints "NO LOC ASSGN" instead, nobody has given it a
// place: it cannot be pulled, and on a delivery it cannot be set to transfer
// either. That is an error on any sale, pickup or delivery. (A line that is
// back ordered prints no location at all, which is as it should be.)
//
// Returns the lines found, for the warning on screen.
function diffLocations(jsonInvoice, mssqlRecord, out) {
  const ticketLoc = new Map((jsonInvoice.items || []).map((it) => [normalizeItemId(it.itemId), it.loc]));
  const lines = [];
  for (const m of mssqlRecord.items || []) {
    const rows = (m.locRows || []).filter((r) => r.noLoc);
    if (!rows.length) continue;
    const picked = ticketLoc.get(normalizeItemId(m.itemId));
    lines.push({
      itemId: m.itemId,
      product: [m.ven, m.sku].filter(Boolean).join(' '),
      qty: rows.reduce((n, r) => n + (Number(r.qty) || 0), 0),
      ticketLoc: picked || '',
    });
    pushDiff(out, 'items', `${itemLabel(m)}/location`,
      picked ? `a location (Ticket: ${picked})` : 'a location', 'NO LOC ASSGN');
  }
  return lines;
}

// A ticket that sells no goods, only a charge — "Add delivery to sale
// #1308290" — is an add-on to a sale made earlier. Its own totals are just
// the charge, so against the whole RV sale every figure and every line would
// differ. What it asks of RV is narrower: the charge is on the sale, and the
// delivery details it gives (route, date, address) are now the sale's.
function isChargeLine(it) {
  const text = `${it.sku || ''} ${it.description || ''}`.toUpperCase();
  return String(it.ven || '').toUpperCase() === 'CFC' && /\b(DELIVERY|SETUP|SHIP|HANDLING|FREIGHT)\b/.test(text);
}

// A care plan sold as a line: the same test RV's rows are sorted by.
function isCarePlanLine(it) {
  return String(it.ven || '').toUpperCase() === 'USLD' && /\b(SVC|CARE|WARRANTY)\b/i.test(String(it.sku || ''));
}

function compareAddOn(jsonInvoice, mssqlRecord) {
  const out = [];
  diffDeliveryVia(jsonInvoice, mssqlRecord, out);
  diffCustomer(jsonInvoice.customer, mssqlRecord.customer, out);
  // An add-on left on "ASAP" names no date of its own — "delivery will be
  // comp for when chair arrives on sale #1309790" — so it goes out when the
  // sale does, on whatever date the sale already has.
  const ridesWithSale = String(jsonInvoice.dates.effective || '').toUpperCase() === 'ASAP';
  if (!ridesWithSale && !deliveryDatesAgree(jsonInvoice.dates, mssqlRecord.dates, { ticket: jsonInvoice.notes, rv: mssqlRecord.notes })) {
    pushDiff(out, 'dates', 'delivery', jsonInvoice.dates.effective, mssqlRecord.dates.effective);
  }
  // The charge is everything the ticket bills: its lines plus the fee box
  // (one of the two holds the amount, the other a one-cent placeholder).
  const charge = Math.round(((jsonInvoice.items || [])
    .reduce((a, it) => a + (Number(it.extendedPrice) || 0) * (Number(it.qty) || 1), 0)
    + (Number((jsonInvoice.fees || {}).deliveryCharge) || 0)) * 100) / 100;
  const rvCharge = Number((mssqlRecord.fees || {}).deliveryCharge) || 0;
  if (rvCharge + 0.02 < charge) pushDiff(out, 'totals', 'fees.deliveryCharge', charge, rvCharge);
  jsonInvoice.addOn = { charge, rvCharge };
  // Show the charge where the delivery fee is shown: on this kind of ticket
  // it is sold as a line, and the fee box holds only a placeholder.
  jsonInvoice.fees = { ...(jsonInvoice.fees || {}), deliveryCharge: charge };
  // Adding delivery to a sale is exactly when its store lines start to need
  // a transfer.
  const transfer = diffTransfers(jsonInvoice, mssqlRecord, out);
  const noLocation = diffLocations(jsonInvoice, mssqlRecord, out);
  return {
    matched: true,
    diffs: out,
    json: jsonInvoice,
    mssql: mssqlRecord,
    transferChecked: transfer.checked,
    transfer,
    // RV lines left at "NO LOC ASSGN".
    noLocation,
    packageReconciled: { jsonIds: [], mssqlIds: [] },
  };
}

// The other kind of add-on puts goods on an earlier sale: a line that was
// left off the original ticket is written up afterwards — "PLEASE ADD ON TO
// SALE #1317180 AS IT WAS LEFT OFF" — at a cent, because it was already paid
// for as part of that sale. The ticket's money is all placeholders (0.01 a
// line, 0.02 in total), so against the whole RV sale every figure and every
// other line would differ.
//
// Recognised by all three together: the lines and total are cents, there is
// no package, and the note says to add to the very sale that was found.
function isGoodsAddOn(jsonInvoice, mssqlRecord, goods) {
  const saleNo = String(mssqlRecord.salesNo || '').replace(/\D/g, '');
  if (!goods.length || !saleNo || (jsonInvoice.packages || []).length) return false;
  const lines = jsonInvoice.items || [];
  if (!lines.every((it) => (Number(it.extendedPrice) || 0) <= 0.01)) return false;
  if ((Number((jsonInvoice.totals || {}).total) || 0) > 0.01 * (lines.length + 2) + 0.001) return false;
  // "add on to sale 1317180", "please apply this to original sale 2331130".
  return new RegExp(`\\b(?:add(?:ed|ing|s)?|appl(?:y|ied|ies|ying))\\b[^.]*\\b${saleNo}\\b`, 'i').test(String(jsonInvoice.notes || ''));
}

// What such a ticket asks of RV: each line it lists is on the sale, in at
// least that quantity, as the same product; and the customer and delivery
// details are the sale's.
function compareGoodsAddOn(jsonInvoice, mssqlRecord, goods) {
  const out = [];
  // The route was set when the sale was made, so the rule is worked from the
  // sale's date, not from the day the line was added.
  const saleOrderDate = (mssqlRecord.dates && mssqlRecord.dates.order) || jsonInvoice.dates.order;
  diffDeliveryVia({ ...jsonInvoice, dates: { ...jsonInvoice.dates, order: saleOrderDate } }, mssqlRecord, out);
  diffCustomer(jsonInvoice.customer, mssqlRecord.customer, out);
  // An add-on left on "ASAP" names no date of its own — "delivery will be
  // comp for when chair arrives on sale #1309790" — so it goes out when the
  // sale does, on whatever date the sale already has.
  const ridesWithSale = String(jsonInvoice.dates.effective || '').toUpperCase() === 'ASAP';
  if (!ridesWithSale && !deliveryDatesAgree(jsonInvoice.dates, mssqlRecord.dates, { ticket: jsonInvoice.notes, rv: mssqlRecord.notes })) {
    pushDiff(out, 'dates', 'delivery', jsonInvoice.dates.effective, mssqlRecord.dates.effective);
  }

  const rvItems = mssqlRecord.items || [];
  const link = { jsonConsumed: new Set(), mssqlConsumed: new Set() };
  const added = [];
  for (const line of goods) {
    const sameId = rvItems.filter((m) => normalizeItemId(m.itemId) === normalizeItemId(line.itemId));
    const match = sameId.find((m) => itemKey(m) === itemKey(line)) || (sameId.length === 1 ? sameId[0] : null);
    const want = Number(line.qty) || 0;
    const have = match ? (Number(match.qty) || 0) : 0;
    added.push({ itemId: String(line.itemId), label: [line.ven, line.sku].filter(Boolean).join(' '), qty: want, rvQty: have });
    if (!match) { pushDiff(out, 'items', `missing-in-mssql:${itemLabel(line)}`, line, null); continue; }
    // RV's quantity is the sale's own plus what was added, so it may be more
    // than the ticket's but not less.
    diffItems([{ ...line, qty: have >= want ? have : want }], [match], out, link);
  }
  jsonInvoice.items = goods;
  jsonInvoice.addOn = { goods: true, lines: added, saleOrderDate };

  const transfer = diffTransfers(jsonInvoice, mssqlRecord, out);
  const noLocation = diffLocations(jsonInvoice, mssqlRecord, out);
  return {
    matched: true,
    diffs: out,
    json: jsonInvoice,
    mssql: mssqlRecord,
    transferChecked: transfer.checked,
    transfer,
    // RV lines left at "NO LOC ASSGN".
    noLocation,
    packageReconciled: { jsonIds: [], mssqlIds: [] },
    itemPairs: link.itemPairs || [],
  };
}

function compare(jsonInvoice, mssqlRecord) {
  const out = [];
  if (!mssqlRecord) {
    return { matched: false, reason: 'no-mssql-record', diffs: [], json: jsonInvoice, mssql: null };
  }
  // An add-on ticket bills a charge and no goods. The charge is either sold
  // as a line ("CFC DELIVERY CHARGE AND SETUP") or typed in the delivery-fee
  // box, in which case the form's one required line is a miscellaneous item
  // at a cent ("please deliver open sale").
  const lines = jsonInvoice.items || [];
  const isPlaceholder = (it) => normalizeItemId(it.itemId) === '3175' && (Number(it.extendedPrice) || 0) <= 0.01;
  const goods = lines.filter((it) => !isChargeLine(it) && !isPlaceholder(it));
  const billsACharge = lines.some(isChargeLine) || (Number((jsonInvoice.fees || {}).deliveryCharge) || 0) > 0.01;
  if (lines.length && !goods.length && billsACharge && !(jsonInvoice.packages || []).length) {
    return compareAddOn(jsonInvoice, mssqlRecord);
  }
  if (isGoodsAddOn(jsonInvoice, mssqlRecord, goods)) {
    return compareGoodsAddOn(jsonInvoice, mssqlRecord, goods);
  }
  // On a sale of goods, delivery can be billed in two places at once: the
  // fee box (499.00) and a line added for the extra ("CFC DELIVERY FEE",
  // 78.00). RV has one delivery charge for the lot (577.00) and never lists
  // a charge among the goods, so such a line belongs with the fee, not with
  // the items.
  const feeLines = lines.filter(isChargeLine);
  if (feeLines.length) {
    const amount = (it) => (Number(it.extendedPrice) || 0) * (Number(it.qty) || 1);
    const inBox = Number((jsonInvoice.fees || {}).deliveryCharge) || 0;
    const onLines = feeLines.reduce((a, it) => a + amount(it), 0);
    jsonInvoice.fees = { ...(jsonInvoice.fees || {}), deliveryCharge: Math.round((inBox + onLines) * 100) / 100 };
    jsonInvoice.items = lines.filter((it) => !isChargeLine(it));
    jsonInvoice.deliveryBilledAs = {
      feeBox: inBox,
      lines: feeLines.map((it) => ({ label: [it.ven, it.sku].filter(Boolean).join(' '), amount: amount(it) })),
    };
  }
  // The care plan is normally the amount in its fee box. It can instead be
  // sold as a line — vendor USLD, "SCNA SC TC VIPPET TOTAL CARE", 300.00 —
  // with the box left at 0. RV has the plan as one charge either way, so the
  // line belongs with the fee, and it also says which plan was sold.
  const planLines = (jsonInvoice.items || []).filter(isCarePlanLine);
  if (planLines.length) {
    const amount = (it) => (Number(it.extendedPrice) || 0) * (Number(it.qty) || 1);
    const inBox = Number((jsonInvoice.fees || {}).carePlanCharge) || 0;
    const onLines = planLines.reduce((a, it) => a + amount(it), 0);
    const name = (it) => [normalizeItemId(it.itemId), it.label || [it.ven, it.sku].filter(Boolean).join(' ')].filter(Boolean).join(' ');
    jsonInvoice.fees = {
      ...(jsonInvoice.fees || {}),
      carePlanCharge: Math.round((inBox + onLines) * 100) / 100,
      carePlanItem: planLines.map(name).join(', '),
    };
    jsonInvoice.items = (jsonInvoice.items || []).filter((it) => !isCarePlanLine(it));
    jsonInvoice.carePlanBilledAs = {
      feeBox: inBox,
      lines: planLines.map((it) => ({ label: [it.ven, it.sku].filter(Boolean).join(' '), amount: amount(it) })),
    };
    const rvPlans = (mssqlRecord.fees || {}).carePlanItems || [];
    mssqlRecord.fees = { ...(mssqlRecord.fees || {}), carePlanItem: rvPlans.map(name).join(', ') };
    // The plan named on the Ticket has to be the one on RV.
    const rvIds = new Set(rvPlans.map((p) => normalizeItemId(p.itemId)));
    const other = planLines.filter((it) => normalizeItemId(it.itemId) && !rvIds.has(normalizeItemId(it.itemId)));
    if (other.length && rvPlans.length) {
      pushDiff(out, 'totals', 'fees.carePlanItem', jsonInvoice.fees.carePlanItem, mssqlRecord.fees.carePlanItem);
    }
  }
  diffDeliveryVia(jsonInvoice, mssqlRecord, out);
  diffFees(jsonInvoice, mssqlRecord, out);
  diffCustomer(jsonInvoice.customer, mssqlRecord.customer, out);
  // pass noTaxSale flag into diffTotals so tax+total checks can be skipped
  diffDates(jsonInvoice.dates, mssqlRecord.dates, out, { ticket: jsonInvoice.notes, rv: mssqlRecord.notes });
  diffTotals(jsonInvoice.totals, mssqlRecord.totals, out, { noTaxSale: jsonInvoice.noTaxSale, ticketNote: jsonInvoice.notes });
  const pkgLink = linkTicketPackageLines(jsonInvoice, mssqlRecord, out);
  linkSetLines(jsonInvoice, mssqlRecord, pkgLink);
  linkBedLines(jsonInvoice, mssqlRecord, pkgLink, out);
  diffPackages(jsonInvoice.packages, mssqlRecord.packages, out, pkgLink, mssqlRecord.items);
  diffItems(jsonInvoice.items, mssqlRecord.items, out, pkgLink);
  const transfer = diffTransfers(jsonInvoice, mssqlRecord, out);
  const noLocation = diffLocations(jsonInvoice, mssqlRecord, out);
  return {
    matched: true,
    diffs: out,
    json: jsonInvoice,
    mssql: mssqlRecord,
    transferChecked: transfer.checked,
    transfer,
    // RV lines left at "NO LOC ASSGN".
    noLocation,
    // Rows the two sides account for differently but agree on, via a package.
    // `keys`: a bed on the Ticket and its pieces on RV (linkBedLines) — each
    // side shows its own lines, with no "(not on this side)" for the other's.
    packageReconciled: { jsonIds: pkgLink.jsonIds, mssqlIds: pkgLink.mssqlIds, keys: pkgLink.pieceKeys || [] },
    // Generic "*" lines matched although the two sides key them differently.
    itemPairs: pkgLink.itemPairs || [],
  };
}

module.exports = {
  compare,
  // Shared with the return-ticket audit so both judge items the same way.
  internals: {
    eqStr, eqNum, pushDiff, diffCustomer, diffItems,
    normalizeItemId, itemKey, itemLabel, productBag, bagsEqual, skuAlternatives,
  },
};
