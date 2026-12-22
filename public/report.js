// Day report: one row per ticket, one column per audited field, a tick where
// the Ticket and RV agree and a cross where they do not.
//
// It asks the same /api/audit the main page uses, one ticket at a time, so a
// cell here and the audit page can never disagree about a sale.

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

// Columns, in display order. `keys` are the audit's own mismatch names
// (group/field) that land in the column.
const COLUMNS = [
  { id: 'name',     group: 'Customer', label: 'Name',        keys: ['customer/name'] },
  { id: 'cell',     group: 'Customer', label: 'Cell',        keys: ['customer/cell'] },
  { id: 'home',     group: 'Customer', label: 'Home',        keys: ['customer/home'] },
  { id: 'email',    group: 'Customer', label: 'Email',       keys: ['customer/email'] },
  { id: 'billAddr', group: 'Billing',  label: 'Address',     keys: ['customer/billing.address', 'customer/billing.address2'] },
  { id: 'billCity', group: 'Billing',  label: 'City/St/Zip', keys: ['customer/billing.city', 'customer/billing.state', 'customer/billing.zip'] },
  { id: 'delAddr',  group: 'Delivery', label: 'Address',     keys: ['customer/delivery.address', 'customer/delivery.address2'] },
  { id: 'delCity',  group: 'Delivery', label: 'City/St/Zip', keys: ['customer/delivery.city', 'customer/delivery.state', 'customer/delivery.zip'] },
  { id: 'order',    group: 'Dates',    label: 'Order',       keys: ['dates/order', 'dates/returnDate'] },
  { id: 'delivery', group: 'Dates',    label: 'Deliv/Pickup', keys: ['dates/delivery'] },
  { id: 'route',    group: 'Dates',    label: 'Route',       keys: ['dates/deliveryVia'] },
  { id: 'subtotal', group: 'Totals',   label: 'Subtotal',    keys: ['totals/subtotal'] },
  { id: 'tax',      group: 'Totals',   label: 'Tax',         keys: ['totals/tax'] },
  { id: 'total',    group: 'Totals',   label: 'Total',       keys: ['totals/total'] },
  { id: 'paid',     group: 'Totals',   label: 'Paid',        keys: ['totals/amountPaid'] },
  { id: 'balance',  group: 'Totals',   label: 'Balance',     keys: ['totals/balanceDue'] },
  { id: 'terms',    group: 'Totals',   label: 'Terms',       keys: ['totals/terms'] },
  { id: 'fees',     group: 'Totals',   label: 'Fees',        keys: ['totals/fees.deliveryCharge', 'totals/fees.carePlanCharge', 'totals/fees.carePlanItem'] },
  { id: 'packages', group: 'Lines',    label: 'Packages',    groupKey: 'packages' },
  { id: 'items',    group: 'Lines',    label: 'Items',       groupKey: 'items' },
  // A delivery line picked from a store has to be marked "T" on RV (transfer
  // to the warehouse, 999). Not checked on a pickup.
  { id: 'transfer', group: 'Lines',    label: 'Transfer',    groupKey: 'transfer' },
];
const isTransferDiff = (d) => d.group === 'items' && /\/transfer$/.test(String(d.field));
const KEY_TO_COL = new Map(COLUMNS.flatMap((c) => (c.keys || []).map((k) => [k, c.id])));

// What a return ticket is actually checked on; the rest shows as "not checked".
const RETURN_CHECKED = new Set(['name', 'cell', 'home', 'email', 'billAddr', 'billCity', 'delAddr', 'delCity',
  'order', 'subtotal', 'tax', 'total', 'items']);

const FIELD_NAMES = {
  'customer/name': 'Name', 'customer/cell': 'Cell phone', 'customer/home': 'Home phone', 'customer/email': 'Email',
  'customer/billing.address': 'Billing address', 'customer/billing.address2': 'Billing address line 2',
  'customer/billing.city': 'Billing city', 'customer/billing.state': 'Billing state', 'customer/billing.zip': 'Billing zip',
  'customer/delivery.address': 'Delivery address', 'customer/delivery.address2': 'Delivery address line 2',
  'customer/delivery.city': 'Delivery city', 'customer/delivery.state': 'Delivery state', 'customer/delivery.zip': 'Delivery zip',
  'customer/rvSaleNumber': 'RV sale number on the return ticket',
  'dates/order': 'Order date', 'dates/returnDate': 'Return date', 'dates/delivery': 'Delivery / pickup date',
  'dates/deliveryVia': 'Delivery route',
  'totals/subtotal': 'Subtotal', 'totals/tax': 'Tax', 'totals/total': 'Total', 'totals/amountPaid': 'Paid',
  'totals/balanceDue': 'Balance due', 'totals/terms': 'Terms',
  'totals/fees.deliveryCharge': 'Delivery charge', 'totals/fees.carePlanCharge': 'Care plan charge', 'totals/fees.carePlanItem': 'Care plan item',
};

let invoices = [];            // the day's tickets, as /api/invoices lists them
const audits = new Map();     // ticket id -> audit result (or { failed })
const openRows = new Set();
let store = '';
let runId = 0;                // lets a newer Load abandon an older one

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function getJSON(url) {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok && data.ok === undefined) throw new Error(data.error || res.statusText);
  return data;
}

// --- one ticket's audit, reduced to what the table shows ---------------------

function value(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) return v.join(', ');
  // A whole line or package: say which one.
  const bits = [v.itemId, v.ven, v.sku || v.label, v.description].filter(Boolean);
  if (v.qty !== undefined && v.qty !== '') bits.push(`qty ${v.qty}`);
  if (v.price !== undefined) bits.push(`$${Number(v.price).toFixed(2)}`);
  return bits.join(' · ') || '—';
}

function fieldName(d) {
  const key = `${d.group}/${d.field}`;
  if (FIELD_NAMES[key]) return FIELD_NAMES[key];
  const f = String(d.field);
  if (f.startsWith('missing-in-mssql:')) return `${d.group === 'packages' ? 'Package' : 'Item'} not on RV: ${f.slice(17)}`;
  if (f.startsWith('missing-in-json:'))  return `${d.group === 'packages' ? 'Package' : 'Item'} not on the Ticket: ${f.slice(16)}`;
  if (f.startsWith('returned:'))         return `Returned item: ${f.slice(9)}`;
  const slash = f.lastIndexOf('/');
  if (slash > 0) {
    const what = { qty: 'quantity', ven: 'vendor', 'sku+cover': 'SKU / cover', description: 'description',
      salePrice: 'sale price', price: 'price', items: 'items', sku: 'SKU',
      transfer: 'transfer mark (T)', location: 'no location on RV' }[f.slice(slash + 1)] || f.slice(slash + 1);
    return `${d.group === 'packages' ? 'Package' : 'Item'} ${f.slice(0, slash)} — ${what}`;
  }
  return `${d.group} ${f}`;
}

function summarise(data) {
  if (!data || data.failed) return { state: 'failed', message: (data && data.failed) || 'The check failed.' };
  if (data.ok === false || !data.matched) {
    const message = data.stage === 'drive-download'
      ? 'Drive will not release the SALES EDIT'
      : data.notFiledYet ? 'Sale folder is on Drive but has no SALES EDIT in it yet'
        : (data.stage === 'drive-search' || !data.stage ? 'No SALES EDIT found on Drive' : (data.error || 'Could not read the SALES EDIT'));
    return { state: 'none', message, detail: data.error || '' };
  }

  const diffs = (data.diffs || []).filter((d) => d.field !== '_note');
  const cells = {};
  for (const c of COLUMNS) cells[c.id] = { bad: [] };
  const other = [];
  let saleNoBad = null;
  for (const d of diffs) {
    const key = `${d.group}/${d.field}`;
    if (key === 'customer/rvSaleNumber') { saleNoBad = d; continue; }
    const col = KEY_TO_COL.get(key) || (isTransferDiff(d) ? 'transfer'
      : d.group === 'packages' ? 'packages' : d.group === 'items' ? 'items' : null);
    if (col) cells[col].bad.push(d); else other.push(d);
  }

  // Cells the audit never looked at for this sale.
  const isReturn = Boolean(data.returnAudit);
  const skip = new Set();
  if (isReturn) for (const c of COLUMNS) if (!RETURN_CHECKED.has(c.id)) skip.add(c.id);
  if (isReturn && data.returnAudit.mode !== 'in-place') skip.add('order');
  // An add-on ticket (a delivery charge added to an earlier sale) is checked
  // on the customer, the delivery details and the charge only.
  const isAddOn = Boolean(data.json && data.json.addOn);
  // (An add-on of goods is checked on the lines it adds as well.)
  const addsGoods = isAddOn && Boolean(data.json.addOn.goods);
  if (isAddOn) for (const id of ['order', 'subtotal', 'tax', 'total', 'paid', 'balance', 'terms', 'packages', 'items']) if (!(addsGoods && id === 'items')) skip.add(id);
  if (!isReturn) {
    const via = String((data.mssql && data.mssql.deliveryVia) || '').toUpperCase();
    if (data.expectedDeliveryVia === null || data.expectedDeliveryVia === undefined || /SEE DETAIL ITEMS/.test(via)) skip.add('route');
    if (data.json && data.json.noTaxSale) { skip.add('tax'); skip.add('total'); }
    const hasPackages = ((data.json && data.json.packages) || []).length || ((data.mssql && data.mssql.packages) || []).length;
    if (!hasPackages) skip.add('packages');
  }
  // The transfer mark is only looked at on a delivery.
  if (!data.transferChecked) skip.add('transfer');
  for (const id of skip) if (!cells[id].bad.length) cells[id].skip = true;

  return {
    state: 'audited',
    salesNo: (data.mssql && data.mssql.salesNo) || '',
    saleNoBad,
    cells,
    other,
    diffs,
    isReturn,
    isAddOn,
    combined: ((data.json && data.json.combinedWith) || []).map((c) => c.id),
    count: diffs.length,
  };
}

// --- rendering ---------------------------------------------------------------

function visibleInvoices() {
  const onlyBad = $('#rpOnlyBad').checked;
  return invoices.filter((inv) => {
    if (store && (inv.storeLocation || '') !== store) return false;
    if (!onlyBad) return true;
    const s = audits.has(inv.id) ? summarise(audits.get(inv.id)) : null;
    return !s || s.state !== 'audited' || s.count > 0;       // still checking, or has something to show
  });
}

function renderSummary() {
  const list = invoices.filter((inv) => !store || (inv.storeLocation || '') === store);
  const done = list.filter((inv) => audits.has(inv.id));
  const sums = done.map((inv) => summarise(audits.get(inv.id)));
  const clean = sums.filter((s) => s.state === 'audited' && s.count === 0).length;
  const bad = sums.filter((s) => s.state === 'audited' && s.count > 0).length;
  const none = sums.filter((s) => s.state !== 'audited').length;
  const fields = sums.reduce((a, s) => a + (s.state === 'audited' ? s.count : 0), 0);
  $('#rpSummary').innerHTML = `
    <div class="rp-stat"><div class="n">${list.length}</div><div class="l">Sales</div></div>
    <div class="rp-stat ok"><div class="n">${clean}</div><div class="l">All match</div></div>
    <div class="rp-stat bad"><div class="n">${bad}</div><div class="l">With mismatches</div></div>
    <div class="rp-stat bad"><div class="n">${fields}</div><div class="l">Fields not matching</div></div>
    <div class="rp-stat warn"><div class="n">${none}</div><div class="l">Not audited</div></div>
    ${done.length < list.length ? `<div class="rp-progress">Checking ${done.length} of ${list.length}…</div>` : ''}`;
}

function cellHtml(col, cell) {
  if (cell.bad.length) {
    const tip = cell.bad.map((d) => `${fieldName(d)}\nTicket: ${value(d.json)}\nRV: ${value(d.mssql)}`).join('\n\n');
    const n = col.groupKey && cell.bad.length > 1 ? ` ${cell.bad.length}` : '';
    return `<span class="rp-no" title="${esc(tip)}">✗${n}</span>`;
  }
  if (cell.skip) return '<span class="rp-na" title="not checked for this sale">–</span>';
  return '<span class="rp-yes">✓</span>';
}

function rowHtml(inv) {
  const tags = [];
  if (String(inv.transactionMode || '').toUpperCase() === 'RETURN') tags.push('<span class="opt-tag tag-return">Return</span>');
  const sub = `#${esc(inv.id)} · ${esc(inv.storeLocation || '')} · $${Number(inv.total || 0).toFixed(2)}`;
  const span = COLUMNS.length + 1;

  if (!audits.has(inv.id)) {
    return `<tr class="row" data-id="${inv.id}">
      <td class="pin1 rp-sale rp-wait">…</td>
      <td class="pin2"><div class="rp-cust">${esc(inv.name || '—')} ${tags.join(' ')}</div><div class="rp-sub">${sub}</div></td>
      <td class="rp-msg rp-wait" colspan="${span}">checking…</td></tr>`;
  }

  const s = summarise(audits.get(inv.id));
  if (s.state !== 'audited') {
    return `<tr class="row" data-id="${inv.id}">
      <td class="pin1 rp-sale">—</td>
      <td class="pin2"><div class="rp-cust">${esc(inv.name || '—')} ${tags.join(' ')}</div><div class="rp-sub">${sub}</div></td>
      <td class="rp-msg" colspan="${span}" title="${esc(s.detail || '')}">${esc(s.message)}</td></tr>`;
  }

  if (s.combined.length) tags.push(`<span class="opt-tag tag-delivery" title="RV has this ticket and #${esc(s.combined.join(', #'))} on one sale; they are audited together">Combined</span>`);
  if (s.isAddOn) tags.push('<span class="opt-tag tag-pickup" title="Adds a charge to an earlier sale; only the customer, delivery details and the charge are checked">Add-on</span>');
  const saleTip = s.saleNoBad ? ` title="The return ticket quotes sale ${esc(value(s.saleNoBad.json))}; RV sale is ${esc(value(s.saleNoBad.mssql))}"` : '';
  let lastGroup = '';
  const cells = COLUMNS.map((c) => {
    const start = c.group !== lastGroup ? ' g-start' : '';
    lastGroup = c.group;
    return `<td class="${start.trim()}">${cellHtml(c, s.cells[c.id])}</td>`;
  }).join('');

  const main = `<tr class="row${openRows.has(inv.id) ? ' open' : ''}" data-id="${inv.id}">
      <td class="pin1 rp-sale${s.saleNoBad ? ' bad' : ''}"${saleTip}>${esc(s.salesNo || '—')}${s.saleNoBad ? ' ✗' : ''}</td>
      <td class="pin2"><div class="rp-cust">${esc(inv.name || '—')} ${tags.join(' ')}</div><div class="rp-sub">${sub}</div></td>
      ${cells}
      <td class="g-start"><span class="rp-count ${s.count ? 'bad' : 'ok'}">${s.count ? s.count : '✓'}</span></td>
    </tr>`;
  return openRows.has(inv.id) ? main + detailHtml(inv, s) : main;
}

function detailHtml(inv, s) {
  const date = $('#rpDate').value;
  const link = `/?date=${encodeURIComponent(date)}&invoice=${encodeURIComponent(inv.id)}`;
  const body = s.count
    ? `<table class="rp-diffs">
        <thead><tr><th>Field</th><th>Ticket</th><th>RV</th></tr></thead>
        <tbody>${s.diffs.map((d) => `<tr><td>${esc(fieldName(d))}</td><td>${esc(value(d.json))}</td><td class="rv">${esc(value(d.mssql))}</td></tr>`).join('')}</tbody>
      </table>`
    : '<div class="rp-sub">Every audited field matches.</div>';
  return `<tr class="detail"><td colspan="${COLUMNS.length + 3}">
      <div class="rp-detail-head"><b>${esc(inv.name || '')}</b> · sale #${esc(s.salesNo || '—')} · ${s.count} not matching
        <a href="${link}" target="_blank" rel="noopener">Open the full audit ↗</a></div>
      ${body}</td></tr>`;
}

function renderTable() {
  const list = visibleInvoices();
  if (!invoices.length) {
    $('#rpTable').innerHTML = '<tbody><tr><td class="rp-empty">No sales for this date.</td></tr></tbody>';
    return;
  }

  // Group header row: one cell spanning each run of columns in the same group.
  const groups = [];
  for (const c of COLUMNS) {
    const last = groups[groups.length - 1];
    if (last && last.name === c.group) last.span++; else groups.push({ name: c.group, span: 1 });
  }
  let lastGroup = '';
  const head = `<thead>
    <tr class="groups"><th class="pin1"></th><th class="pin2"></th>
      ${groups.map((g) => `<th class="g-start" colspan="${g.span}">${esc(g.name)}</th>`).join('')}<th class="g-start"></th></tr>
    <tr class="cols"><th class="pin1">Sale #</th><th class="pin2">Customer</th>
      ${COLUMNS.map((c) => { const start = c.group !== lastGroup ? ' class="g-start"' : ''; lastGroup = c.group; return `<th${start}>${esc(c.label)}</th>`; }).join('')}
      <th class="g-start" title="Fields not matching">✗</th></tr>
  </thead>`;

  const rows = list.length
    ? list.map(rowHtml).join('')
    : `<tr><td class="rp-empty" colspan="${COLUMNS.length + 3}">Nothing to show — every sale matches.</td></tr>`;
  $('#rpTable').innerHTML = `${head}<tbody>${rows}</tbody>`;
}

function render() { renderSummary(); renderTable(); }

// --- loading -----------------------------------------------------------------

async function load() {
  const date = $('#rpDate').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const mine = ++runId;
  history.replaceState(null, '', `?date=${date}`);
  document.title = `Audit Report ${date}`;
  invoices = [];
  audits.clear();
  openRows.clear();
  $('#rpSummary').innerHTML = '<div class="rp-progress">Loading the day\'s sales…</div>';
  $('#rpTable').innerHTML = '';

  try {
    const data = await getJSON(`/api/invoices?date=${date}`);
    if (mine !== runId) return;
    invoices = data.invoices || [];
  } catch (e) {
    $('#rpSummary').innerHTML = `<div class="banner error">${esc(e.message)}</div>`;
    return;
  }
  render();

  // A few at a time — each one may pull a PDF off Drive.
  const queue = invoices.slice();
  const worker = async () => {
    while (queue.length && mine === runId) {
      const inv = queue.shift();
      let result;
      try { result = await getJSON(`/api/audit?date=${date}&invoiceId=${inv.id}`); }
      catch (e) { result = { failed: e.message }; }
      if (mine !== runId) return;
      audits.set(inv.id, result);
      render();
    }
  };
  await Promise.all([1, 2, 3, 4].map(worker));
}

// One line per sale, the same ticks and crosses as words, for a spreadsheet.
function downloadCsv() {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Sale #', 'Ticket #', 'Customer', 'Store', 'Type', 'Total', ...COLUMNS.map((c) => `${c.group} ${c.label}`), 'Not matching', 'Details'].map(q).join(',')];
  for (const inv of visibleInvoices()) {
    const s = audits.has(inv.id) ? summarise(audits.get(inv.id)) : null;
    const base = [inv.id, inv.name, inv.storeLocation, inv.transactionMode, Number(inv.total || 0).toFixed(2)];
    if (!s || s.state !== 'audited') {
      lines.push(['', ...base, ...COLUMNS.map(() => ''), '', s ? s.message : 'not checked yet'].map(q).join(','));
      continue;
    }
    const marks = COLUMNS.map((c) => (s.cells[c.id].bad.length ? 'NO' : (s.cells[c.id].skip ? '-' : 'OK')));
    const details = s.diffs.map((d) => `${fieldName(d)}: ticket ${value(d.json)} / RV ${value(d.mssql)}`).join(' | ');
    lines.push([s.salesNo, ...base, ...marks, s.count, details].map(q).join(','));
  }
  const blob = new Blob([`﻿${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `audit-report-${$('#rpDate').value}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function init() {
  let theme = 'dark';
  try { theme = localStorage.getItem('sa-theme') || 'dark'; } catch (e) { /* storage blocked */ }
  document.documentElement.setAttribute('data-theme', theme);

  const q = new URLSearchParams(location.search);
  $('#rpDate').value = /^\d{4}-\d{2}-\d{2}$/.test(q.get('date') || '') ? q.get('date') : todayISO();

  $('#rpLoad').addEventListener('click', load);
  $('#rpDate').addEventListener('change', load);
  $('#rpOnlyBad').addEventListener('change', render);
  $('#rpPrint').addEventListener('click', () => window.print());
  $('#rpCsv').addEventListener('click', downloadCsv);
  document.querySelectorAll('.store-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.store-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      store = btn.dataset.store || '';
      render();
    });
  });
  // Click a row to see what differs.
  $('#rpTable').addEventListener('click', (ev) => {
    if (ev.target.closest('a')) return;
    const row = ev.target.closest('tr.row');
    if (!row) return;
    const id = Number(row.dataset.id);
    if (!audits.has(id)) return;
    if (openRows.has(id)) openRows.delete(id); else openRows.add(id);
    renderTable();
  });

  load();
}

init();
