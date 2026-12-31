// Normalize an invoices-archive record (form_json based) into a flat shape
// the comparison engine can consume.

function toNumber(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(String(v).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function toStr(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

// "05-15-2026" or "2026-05-15T00:00:00.000Z" -> "2026-05-15"
function normalizeDate(s) {
  if (!s) return '';
  const str = String(s).trim();
  let m = str.match(/^(\d{2})-(\d{2})-(\d{4})$/);          // MM-DD-YYYY
  if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);                // YYYY-MM-DD[Tdate...]
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = str.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);             // MM/DD/YYYY
  if (m) return `${m[3]}-${m[1]}-${m[2]}`;
  return str;
}

function normalizePhone(s) {
  const digits = toStr(s).replace(/\D+/g, '');
  // Treat placeholder values (all zeros, or fewer than 7 digits) as empty so
  // callers can fall back to another phone field.
  if (!digits) return '';
  if (/^0+$/.test(digits)) return '';
  if (digits.length < 7) return '';
  return digits;
}

// The Ticket has two name boxes. The second is used three ways:
//  - a second person, in full — "Billy Lisenbee" / "Janet Lisenbee" — and RV
//    files the sale under either of them;
//  - a second person by first name only — "Billy Lisenbee" / "Janet";
//  - the surname, when only the first name went in the first box — "Tony" /
//    "Barfield" is one customer, Tony Barfield.
// Comes back as the customer's name and, where there is one, the second
// person's.
function ticketNames(bill) {
  const first = toStr(bill.name1);
  const second = toStr(bill.name2);
  const oneWord = (s) => Boolean(s) && !/\s/.test(s);
  if (!second) return { name: first, name2: '' };
  if (oneWord(first) && oneWord(second)) return { name: `${first} ${second}`, name2: '' };
  if (first && oneWord(second)) return { name: first, name2: `${second} ${first.split(/\s+/).pop()}` };
  return { name: first, name2: second };
}

function blankIfNone(s) {
  return /^(n\/?a|none|-+)$/i.test(String(s || '').trim()) ? '' : s;
}

// A line's description as written on the Ticket. The override box of a
// generic "*" line can open holding the catalogue's own text for that id,
// padded out to the column width ("CNTR HT SWIVEL STOOL **AS IS**" and 362
// spaces), and what is typed then lands after the padding ("…RECLINER").
// The typed part is the description; the text in front is only what the
// generic id happens to be called.
function typedDescription(it) {
  const typed = String(it.descriptionOverride || '');
  const stock = toStr(it.description);
  const parts = typed.split(/\s{10,}/).map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1 && stock && parts[0].toLowerCase() === stock.toLowerCase()) return parts.slice(1).join(' ');
  return typed.trim() || it.description;
}

function normalizeInvoice(rec) {
  const fj = rec.form_json || {};
  const bill = fj.billTo || {};
  const ship = fj.shipTo || {};
  const items = Array.isArray(fj.items) ? fj.items : [];

  // shipTo can be a placeholder ("SAME_AS_BILLING" with empty fields) or a
  // real different address. Use billTo as the delivery fallback when same.
  const sameAsBilling = String(fj.sameAsBilling || '').toLowerCase() === 'yes'
    || String(ship.name1 || '').toUpperCase() === 'SAME_AS_BILLING'
    || !toStr(ship.address_1);
  const delivSrc = sameAsBilling ? bill : ship;

  // A RETURN ticket ("RTS") lists the lines being returned — negative
  // quantity, flagged isReturn, no RV item id — plus any replacement lines.
  // It is audited on those lines, not as a sale (see compare/returnAudit).
  const isReturn = toStr(rec.transaction_mode || fj.transactionMode).toUpperCase() === 'RETURN';
  const isReturnLine = (it) => String(it.isReturn) === 'true' || toNumber(it.qty) < 0;

  return {
    id: rec.id,
    slug: rec.slug,
    invoiceType: toStr(rec.invoice_type),
    transactionMode: toStr(rec.transaction_mode),
    isReturn,

    returnInfo: (() => {
      if (!isReturn) return null;
      const rts = (fj.rts && typeof fj.rts === 'object') ? fj.rts : {};
      const sum = (fj.rtsSummary && typeof fj.rtsSummary === 'object') ? fj.rtsSummary : {};
      const round2 = (v) => Math.round(v * 100) / 100;

      // rts.itemsReturning knows how many of the line were originally sold;
      // the ticket's own negative lines are the fallback.
      const listed = Array.isArray(rts.itemsReturning) && rts.itemsReturning.length
        ? rts.itemsReturning
        : items.filter(isReturnLine).map((it) => ({
          originalItemId: it.id, ven: it.ven, sku: it.sku, description: it.description,
          salePrice: it.salePrice, extendedPrice: it.extendedPrice,
          originalQty: Math.abs(toNumber(it.qty)), returnQty: Math.abs(toNumber(it.qty)),
        }));
      const returned = listed.map((it) => ({
        lineId: toStr(it.originalItemId),
        ven: toStr(it.ven),
        sku: toStr(it.sku),
        description: toStr(it.description),
        salePrice: toNumber(it.salePrice),
        // The Ticket's "extended price" is per unit, so a line's value is
        // this times its quantity.
        extendedPrice: toNumber(it.extendedPrice),
        originalQty: toNumber(it.originalQty) || toNumber(it.returnQty) || 1,
        returnQty: toNumber(it.returnQty) || 1,
      }));

      const returnedItemsValue = sum.returnedItemsValue !== undefined
        ? toNumber(sum.returnedItemsValue)
        : round2(returned.reduce((a, r) => a + r.extendedPrice * r.returnQty, 0));
      // Includes a delivery fee or care plan handed back with the items.
      const returnedValue = sum.returnedValue !== undefined ? toNumber(sum.returnedValue) : returnedItemsValue;
      // rtsSubtotal is the replacement items plus the return's delivery and
      // care-plan figures, so the replacement value is what is left once
      // those come off. (A replacement line's own price can't be trusted for
      // this: on an even exchange it is left at list price.)
      const rtsDelivery = toNumber(rts.deliveryCharge);
      const rtsCare = toNumber(rts.carePlanCharge);
      const newItemsValue = sum.rtsSubtotal !== undefined
        ? Math.max(0, round2(toNumber(sum.rtsSubtotal) - rtsDelivery - rtsCare))
        : round2(items.filter((it) => !isReturnLine(it))
          .reduce((a, it) => a + toNumber(it.extendedPrice) * (toNumber(it.qty) || 1), 0));
      // Charges the return itself adds. "Same as original" means the figure
      // is just the original sale's fee carried over, not a new one.
      const sameAsOriginal = (v) => v === true || String(v) === 'true';
      const newCharges = round2(
        (sameAsOriginal(rts.deliverySameAsOriginal) ? 0 : rtsDelivery)
        + (sameAsOriginal(rts.carePlanContinue) ? 0 : rtsCare),
      );

      return {
        originalInvoiceSlug: toStr(fj.originalInvoiceSlug),
        rvNumber: toStr(rts.rvNumber),
        returnDate: normalizeDate(rts.returnDate),
        returned,
        returnedItemsValue,
        returnedValue,
        newItemsValue,
        newCharges,
      };
    })(),

    customer: {
      ...ticketNames(bill),
      cell: normalizePhone(bill.cell),
      home: normalizePhone(bill.home) || normalizePhone(bill.cell),
      // False when the home box was left empty and the cell stands in for it.
      homeGiven: Boolean(normalizePhone(bill.home)),
      email: toStr(bill.email || bill.email_1).toLowerCase(),
      billing: {
        address:  toStr(bill.address_1),
        address2: toStr(bill.address_2),
        city:     toStr(bill.city),
        state:    toStr(bill.state),
        zip:      toStr(bill.zip),
      },
      delivery: {
        name:     sameAsBilling ? ticketNames(bill).name : toStr(delivSrc.name1),
        address:  toStr(delivSrc.address_1),
        address2: toStr(delivSrc.address_2),
        city:     toStr(delivSrc.city),
        state:    toStr(delivSrc.state),
        zip:      toStr(delivSrc.zip),
      },
      sameAsBilling,
      // kept for back-compat in places that haven't switched to billing/* yet
      address: toStr(bill.address_1),
      address2: toStr(bill.address_2),
      city: toStr(bill.city),
      state: toStr(bill.state),
      zip: toStr(bill.zip),
    },

    dates: (() => {
      // Scheduled orders sometimes store the chosen date under
      // form_json.delivery.selectedDate (or pickup.selectedDate) rather than
      // the top-level deliveryDate/pickupDate fields.
      const nested = (key) => (fj[key] && typeof fj[key] === 'object') ? normalizeDate(fj[key].selectedDate) : '';
      const deliveryDate = normalizeDate(fj.deliveryDate) || nested('delivery');
      const pickupDate   = normalizeDate(fj.pickupDate)   || nested('pickup');
      const opt          = toStr(fj.deliveryOption).toLowerCase();
      // Both pickup_asap and delivery_asap map to RV's "ASAP" marker.
      // No delivery option and no date at all: the customer carried the
      // goods out of the store ("took with"). RV books that as a store
      // pickup, ASAP, so it is compared as one — not as a delivery that is
      // missing its date.
      const tookWith = !opt && !deliveryDate && !pickupDate;
      const isAsap   = tookWith || opt === 'pickup_asap' || opt === 'delivery_asap';
      const isPickup = tookWith || opt.startsWith('pickup');
      const effective = isAsap ? 'ASAP' : (deliveryDate || pickupDate);
      return {
        order: normalizeDate(fj.orderDate),
        delivery: deliveryDate,
        pickup: pickupDate,
        deliveryOption: tookWith ? 'took_with' : opt,
        effective,
        isPickup,
        isAsap,
      };
    })(),

    totals: (() => {
      // Paid = sum of cash-equivalent payment methods only. `finance` is a
      // financing commitment (loan approval), not cash received — the RV
      // side won't count it as paid until the lender actually disburses, so
      // we exclude it here too. Falls back to fj.amountPaid when the
      // `payments` sub-object is missing or all-empty.
      const pmts = (fj.payments && typeof fj.payments === 'object') ? fj.payments : null;
      const EXCLUDE = new Set(['finance', 'financing', 'finamount', 'financeamount']);
      let paid;
      let financed = 0;
      if (pmts) {
        // Sum only cash-equivalent methods. Zero is a legitimate result
        // (e.g. finance-only tickets — no cash yet received). The financed
        // amount is kept alongside: RV counts it as received for some lenders.
        paid = 0;
        for (const [k, v] of Object.entries(pmts)) {
          if (EXCLUDE.has(String(k).toLowerCase())) { financed += toNumber(v); continue; }
          paid += toNumber(v);
        }
        // 514.67 + 1246.55 adds up to 1761.2199999999998 as it stands.
        paid = Math.round(paid * 100) / 100;
      } else {
        paid = toNumber(fj.amountPaid);
      }
      const total = toNumber(fj.total);
      // Balance = total - paid so it stays consistent with our (finance-excluded)
      // paid figure. Falls back to fj.balanceDue when we couldn't compute paid.
      const balance = pmts ? Math.round((total - paid) * 100) / 100 : toNumber(fj.balanceDue);
      return {
        subtotal: toNumber(fj.subtotal),
        tax: toNumber(fj.tax),
        total,
        amountPaid: paid,
        financed: Math.round(financed * 100) / 100,
        balanceDue: balance,
        terms: toStr(fj.terms),
      };
    })(),

    fees: {
      deliveryCharge: toNumber(fj.deliveryCharge),
      carePlanCharge: toNumber(fj.carePlanCharge),
    },

    notes: [toStr(fj.note), toStr(fj.note1)].filter(Boolean).join('\n').trim(),
    sellerNames: Array.isArray(fj.sellerNames) ? fj.sellerNames.map((s) => ({
      name: toStr(s.name),
      rv_code: toStr(s.rv_code),
      storeCode: toStr(s.storeCode),
    })) : [],

    // "No Sales Tax" / "No Tax Sale" promo flag — when present in any of the
    // free-text fields, RV may still compute tax but it's a known exception.
    // The diff engine skips the tax + total checks for these tickets.
    noTaxSale: (() => {
      const blob = [
        toStr(fj.taxOverrideReason),
        toStr(fj.systemNotes),
        toStr(fj.note),
        toStr(fj.note1),
      ].join(' ');
      return /no\s*sales\s*tax|no\s*tax\s*sale/i.test(blob);
    })(),

    items: (() => {
      const mapped = items.map((it) => ({
        // The Ticket pads the id out to a fixed width, and now and then a
        // stray character lands after the padding ("1193978      …      8").
        // The id is the first run of characters.
        // A catalogue number typed with the made-to-order star in front
        // ("*3175", the miscellaneous item) is still that catalogue item.
        itemId: (toStr(it.itemId).split(/\s+/)[0] || '').replace(/^\*(?=\d+$)/, ''),
        qty: toNumber(it.qty),
        ven: toStr(it.ven),
        sku: toStr(it.sku),
        // "NA" / "N/A" typed into a required box means there is none.
        grade: blankIfNone(toStr(it.gradeOverride || it.grade)),
        cover: blankIfNone(toStr(it.coverOverride || it.cover)),
        description: toStr(typedDescription(it)),
        salePrice: toNumber(it.salePrice),
        extendedPrice: toNumber(it.extendedPrice),
        // Members of a package carry its key. Their extendedPrice is 0 —
        // the money sits on the package, not the line (see `packages`).
        packageKey: toStr(it.packageKey),
        // On a return ticket: true for a line being handed back, false for
        // a replacement going on the sale.
        isReturn: isReturn && isReturnLine(it),
        // Where the line is to be picked from, as chosen on the Ticket:
        // "999" (warehouse), "S1" / "S2" (a store floor), "SO" (special
        // order). A line split across places lists each.
        loc: [...new Set([].concat(it.locs || [], it.loc || []).map((v) => toStr(v).toUpperCase()).filter(Boolean))].join(', '),
        // Ticked "Took With": the customer carried this line out of the store
        // themselves, even if the rest of the sale is being delivered.
        tookWith: Boolean(it.tw),
      }));
      // Mirror the RV-side aggregation: if the same numeric itemId appears
      // on multiple rows (each qty=1), collapse to a single row with summed
      // qty + extendedPrice. Star items (* prefix) are NEVER merged since
      // each row represents a distinct product variant.
      const norm = (s) => String(s || '').trim().toLowerCase();
      const stripZ = (s) => { const v = norm(s); return /^\d+$/.test(v) ? (v.replace(/^0+/, '') || '0') : v; };
      const groups = new Map();
      let starCounter = 0;
      for (const it of mapped) {
        const id = stripZ(it.itemId);
        const isStar = id.startsWith('*');
        let key;
        if (!id) {
          key = norm(it.sku) || `__row_${starCounter++}`;
        } else if (isStar) {
          key = `__star_${id}_${starCounter++}`;
        } else {
          key = id;
        }
        if (!groups.has(key)) {
          groups.set(key, { ...it });
        } else {
          const g = groups.get(key);
          g.qty = (Number(g.qty) || 0) + (Number(it.qty) || 0);
          g.extendedPrice = (Number(g.extendedPrice) || 0) + (Number(it.extendedPrice) || 0);
          if (!g.packageKey && it.packageKey) g.packageKey = it.packageKey;
          g.loc = [...new Set(`${g.loc || ''}, ${it.loc || ''}`.split(/,\s*/).filter(Boolean))].join(', ');
          if (it.tookWith) g.tookWith = true;
        }
      }
      return [...groups.values()];
    })(),

    // Packages. The Ticket prices a package as a whole and leaves every
    // member line at 0, so without this the package price is invisible to
    // the audit even though RV prints it as its own roll-up row.
    packages: (() => {
      const summary = fj.packageSummary || {};
      const out = [];
      for (const [key, info] of Object.entries(summary)) {
        if (!info || info.applied === false) continue;
        const price = toNumber(info.packagePrice);
        const members = items.filter((it) => toStr(it.packageKey) === key);
        if (!price && !members.length) continue;
        out.push({
          key,
          label: toStr(info.label) || key,
          price,
          listTotal: toNumber(info.computedTotal),
          savings: toNumber(info.savings),
          itemIds: members.map((it) => toStr(it.itemId).split(/\s+/)[0].replace(/^\*(?=\d+$)/, '')).filter(Boolean),
        });
      }
      return out;
    })(),
  };
}

module.exports = { normalizeInvoice, toNumber, toStr, normalizeDate, normalizePhone };
