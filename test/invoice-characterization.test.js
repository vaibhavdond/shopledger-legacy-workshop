var assert = require('node:assert/strict');
var test = require('node:test');
var invoice = require('../lib/invoice');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function recordOrder(db, items, coupon, status) {
  var billed = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '15/11/2021',
    items: items,
    coupon: coupon,
    status: status,
    subtotal: billed.subtotal,
    discount: billed.discount,
    tax: billed.tax,
    total: billed.total
  });
}

function mixedCart() {
  // Checkout copies catalog HSN codes but does not copy gstRate.
  return [
    { id: 1, name: 'Rice', hsn: '1006', price: 1000, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 1000, qty: 1 }
  ];
}

test('invoice total and GST match the billed mixed-rate order', function () {
  var order = recordOrder({ nextOrderId: 1, orders: [] }, mixedCart(), 'SAVE10');
  var printed = invoice.computeInvoiceFigures(order);
  assert.deepEqual(
    { total: printed.total, tax: printed.tax },
    { total: order.total, tax: order.tax }
  );
});

test('checkout caps SAVE10 and apportions it before applying each HSN rate', function () {
  var billed = pricing.computeTotals(mixedCart(), 'SAVE10');
  assert.deepEqual(billed, {
    subtotal: 3000,
    discount: 150,
    taxable: 2850,
    tax: 209,
    cgst: 104.5,
    sgst: 104.5,
    total: 3059,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5,
        gross: 2000, discount: 100, taxable: 1900, tax: 95, net: 1995 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12,
        gross: 1000, discount: 50, taxable: 950, tax: 114, net: 1064 }
    ]
  });
});

test('invoice uses HSN rates and applies capped SAVE10 before GST', function () {
  var order = recordOrder({ nextOrderId: 1, orders: [] }, mixedCart(), 'SAVE10');
  assert.equal(order.total, 3059);
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 3000,
    discount: 150,
    tax: 209,
    cgst: 104.5,
    sgst: 104.5,
    total: 3059,
    rows: [
      { name: 'Rice', sku: '-', hsn: '1006', qty: 2, price: 1000,
        gstPercent: 5, line: 2000, lineTax: 95 },
      { name: 'Ghee', sku: '-', hsn: '0405', qty: 1, price: 1000,
        gstPercent: 12, line: 1000, lineTax: 114 }
    ]
  });
});

test('printable invoice displays billed figures without a reconciliation notice', function () {
  var order = recordOrder({ nextOrderId: 1, orders: [] }, mixedCart(), 'SAVE10');
  var html = invoice.render(order);
  assert.match(html, /5%<\/td><td class="r">₹95\.00/);
  assert.match(html, /12%<\/td><td class="r">₹114\.00/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹209\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹3059\.00/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice honors decimal and zero GST overrides like checkout', function () {
  var items = [
    { id: 1, name: 'Decimal rate', price: 100, qty: 1, gstRate: 0.05 },
    { id: 2, name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ];
  var billed = pricing.computeTotals(items, '');
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepEqual(billed.lines.map(function (line) { return line.tax; }), [5, 0]);
  assert.deepEqual(printed.rows.map(function (row) { return row.lineTax; }), [5, 0]);
  assert.equal(billed.total, 205);
  assert.equal(printed.total, 205);
});

test('invoice sums rounded line GST and splits it like checkout', function () {
  var items = [
    { id: 1, name: 'First line', price: 0.03, qty: 1 },
    { id: 2, name: 'Second line', price: 0.03, qty: 1 }
  ];
  var billed = pricing.computeTotals(items, '');
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepEqual(printed.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [0.02, 0.01, 0.01, 0.08]);
});

test('reconciliation counts invoice differences and excludes cancelled orders', function () {
  var db = { nextOrderId: 1, orders: [] };
  var historicalOrder = recordOrder(db, mixedCart(), 'SAVE10');
  historicalOrder.tax = 210;
  historicalOrder.total = 3060;
  recordOrder(db, [{ id: 3, name: 'Tea', hsn: '0902', price: 100, qty: 1 }], '');
  var cancelledOrder = recordOrder(db, mixedCart(), 'SAVE10', 'cancelled');
  cancelledOrder.total = 3060;

  var reconciliation = reports.getGstReconciliation(db);
  assert.equal(reconciliation.totalChecked, 2);
  assert.equal(reconciliation.mismatchCount, 1);
  assert.equal(reconciliation.totalDelta, 1);
  assert.deepEqual(reconciliation.rows[0], {
    orderId: 1,
    date: '15/11/2021',
    customer: 'Walk-in',
    coupon: 'SAVE10',
    ledgerSubtotal: 3000,
    ledgerDiscount: 150,
    ledgerTax: 210,
    ledgerTotal: 3060,
    invoiceDiscount: 150,
    invoiceTax: 209,
    invoiceTotal: 3059,
    delta: -1,
    matched: false
  });
  assert.equal(reconciliation.rows[1].orderId, 2);
  assert.equal(reconciliation.rows[1].matched, true);
});
