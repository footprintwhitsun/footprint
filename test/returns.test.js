// Refunds on returned goods: each line gives back what was paid for it after its share of the sale's discount.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { share, allocateSale, planReturn, describe } = require('../services/returns');
const figures = require('../services/figures');

const sale = (items, discount = 0, extra = {}) => {
    const gross = items.reduce((s, i) => s + Math.round(i.qty * i.price * 100), 0) / 100;
    return { receipt_number: 'RCP1', items, discount_amount: discount, total_amount: Number((gross - discount + (extra.fee || 0)).toFixed(2)),
        delivery_info: extra.fee ? { enabled: true, fee: extra.fee } : null };
};
const asReturn = (plan) => ({
    is_return: true, total_amount: -plan.refundTotal,
    items: plan.lines.map(l => ({ barcode: l.line.item.barcode, qty: l.qty, price: l.line.price, sale_line: l.line.index, refund_amount: l.refund, unit_cost: l.line.item.unit_cost }))
});
/** Returns the quantities one after another and gives back every refund. */
const inSteps = (s, steps) => {
    const prior = [];
    return steps.map(items => { const p = planReturn(s, prior, items); prior.push(asReturn(p)); return p.refundTotal; });
};
const total = (list) => Number(list.reduce((a, b) => a + b, 0).toFixed(2));
const A = { barcode: 'A', name: 'A', qty: 2, price: 100 };
const B = { barcode: 'B', name: 'B', qty: 1, price: 50 };

test('one item of a discounted sale refunds its net price: 100 on a 250 sale with 10 off gives back 96', () => {
    const p = planReturn(sale([A, B], 10), [], [{ barcode: 'A', qty: 1 }]);
    assert.strictEqual(p.refundTotal, 96);
    assert.strictEqual(p.discountTotal, 4);
    assert.strictEqual(p.lines[0].listed, 100);
});

test('a full return gives back exactly what was paid', () => {
    assert.strictEqual(planReturn(sale([A, B], 10), [], [{ barcode: 'A', qty: 2 }, { barcode: 'B', qty: 1 }]).refundTotal, 240);
});

test('a sale without discount refunds the price as sold, as before', () => {
    const p = planReturn(sale([A, B]), [], [{ barcode: 'A', qty: 1 }, { barcode: 'B', qty: 1 }]);
    assert.strictEqual(p.refundTotal, 150);
    assert.strictEqual(p.discountTotal, 0);
});

test('discount shares add up exactly, with the odd pesewas on the largest remainders', () => {
    assert.deepStrictEqual(share(100, [1, 1, 1]), [34, 33, 33]);
    const s = allocateSale(sale([1, 2, 3].map(n => ({ barcode: 'P' + n, name: 'P', qty: 1, price: 10 })), 1));
    assert.strictEqual(s.lines.reduce((t, l) => t + l.discount, 0), 100);
    assert.strictEqual(s.net, 2900);
});

test('returning piece by piece never drifts from the amount paid', () => {
    const s = sale([{ barcode: 'A', name: 'A', qty: 3, price: 10 }], 0.01); // 29.99 paid for 3
    const one = [{ barcode: 'A', qty: 1 }];
    const steps = inSteps(s, [one, one, one]);
    assert.strictEqual(total(steps), 29.99);
    assert.throws(() => planReturn(s, [asReturn(planReturn(s, [], [{ barcode: 'A', qty: 3 }]))], one), /only 0 remaining/);
});

test('random sales: shares, part returns and totals always reconcile', () => {
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 500; i++) {
        const items = Array.from({ length: 1 + rnd(6) }, (_, k) => ({ barcode: 'P' + k, name: 'P' + k, qty: (1 + rnd(5000)) / (rnd(2) ? 1000 : 1), price: rnd(100000) / 100 }));
        const gross = items.reduce((s, x) => s + Math.round(x.qty * x.price * 100), 0);
        const s = sale(items, rnd(gross + 1) / 100);
        const alloc = allocateSale(s);
        assert.strictEqual(alloc.discount, Math.round(s.discount_amount * 100));
        assert.strictEqual(alloc.net, Math.round(s.total_amount * 100));
        assert.ok(alloc.lines.every(l => l.net >= 0));
        const parts = items.map(x => Math.floor(x.qty * 1000 / 3) / 1000);
        const steps = [parts, parts, items.map((x, k) => Number((x.qty - 2 * parts[k]).toFixed(3)))]
            .map(q => items.map((x, k) => ({ barcode: x.barcode, qty: q[k] })).filter(x => x.qty > 0)).filter(x => x.length);
        assert.strictEqual(total(inSteps(s, steps)), s.total_amount);
    }
});

test('refunds made before discounts were shared cannot lead to paying back more than was paid', () => {
    const s = sale([A, B], 50); // 200 paid
    const old = { is_return: true, total_amount: -200, items: [{ barcode: 'A', qty: 2, price: 100 }] };
    assert.strictEqual(planReturn(s, [old], [{ barcode: 'B', qty: 1 }]).refundTotal, 0);
    assert.strictEqual(describe(s, [old]).refundable, 0);
});

test('more than was sold is refused, also when split over one request', () => {
    assert.throws(() => planReturn(sale([A, B], 10), [], [{ barcode: 'A', qty: 3 }]), /only 2 remaining/);
    assert.throws(() => planReturn(sale([A, B], 10), [], [{ barcode: 'A', qty: 2 }, { barcode: 'A', qty: 1 }]), /only 0 remaining/);
    assert.throws(() => planReturn(sale([A]), [], [{ barcode: 'Z', qty: 1 }]), /was not on receipt/);
    for (const qty of [0, -1, NaN, 'x']) assert.throws(() => planReturn(sale([A]), [], [{ barcode: 'A', qty }]), /Invalid/);
});

test('the same product on two lines is refunded at the price of its own line', () => {
    const s = sale([{ barcode: 'A', name: 'A', qty: 1, price: 100 }, { barcode: 'A', name: 'A', qty: 1, price: 60 }], 16);
    assert.strictEqual(planReturn(s, [], [{ barcode: 'A', qty: 1, line: 1 }]).refundTotal, 54);
    assert.strictEqual(planReturn(s, [], [{ barcode: 'A', qty: 2 }]).refundTotal, 144);
});

test('delivery fee, free goods and full discount', () => {
    assert.strictEqual(planReturn(sale([A], 20, { fee: 30 }), [], [{ barcode: 'A', qty: 2 }]).refundTotal, 180); // the delivery was done
    assert.strictEqual(planReturn(sale([A], 200), [], [{ barcode: 'A', qty: 2 }]).refundTotal, 0);
    const free = sale([A, { barcode: 'F', name: 'Free', qty: 1, price: 0 }], 10);
    assert.strictEqual(planReturn(free, [], [{ barcode: 'F', qty: 1 }]).refundTotal, 0);
    assert.strictEqual(planReturn(free, [], [{ barcode: 'A', qty: 2 }]).refundTotal, 190);
});

test('the sale record is not changed', () => {
    const s = sale([A, B], 10);
    const before = JSON.stringify(s);
    planReturn(s, [], [{ barcode: 'A', qty: 1 }]);
    describe(s, []);
    assert.strictEqual(JSON.stringify(s), before);
});

test('profit: a sale fully returned in steps nets to zero sales and zero cost', () => {
    const s = { ...sale([{ ...A, unit_cost: 60 }, { ...B, unit_cost: 20 }], 10), tax_breakdown: [] };
    const first = asReturn(planReturn(s, [], [{ barcode: 'A', qty: 1 }]));
    const second = asReturn(planReturn(s, [first], [{ barcode: 'A', qty: 1 }, { barcode: 'B', qty: 1 }]));
    const facts = [s, first, second].map(t => figures.saleFacts(t, new Map()));
    for (const key of ['goods', 'cost', 'profit']) assert.ok(Math.abs(facts.reduce((t, x) => t + x[key], 0)) < 0.001, key);
    assert.ok(Math.abs(facts[1].lines[0].revenue + 96) < 0.001);
});

test('the return windows show the same refund the server pays', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui-components.js'), 'utf8');
    const body = src.slice(src.indexOf('function returnRefund('), src.indexOf('function dateRangePicker('));
    const screen = new Function(`${body}; return { returnRefund, returnLineFigures };`)();
    const s = sale([{ barcode: 'A', name: 'A', qty: 7, price: 3.33 }, { barcode: 'B', name: 'B', qty: 2.5, price: 19.99 }], 5.55);
    const prior = [asReturn(planReturn(s, [], [{ barcode: 'A', qty: 2 }, { barcode: 'B', qty: 0.333 }]))];
    for (const line of describe(s, prior).lines) {
        for (const qty of [0.125, 1, line.remaining_qty]) {
            const paid = planReturn(s, prior, [{ barcode: line.barcode, qty }]);
            const shown = screen.returnLineFigures(line, qty);
            assert.strictEqual(shown.refund, paid.refundTotal);
            assert.strictEqual(shown.discount, paid.discountTotal);
        }
    }
});
