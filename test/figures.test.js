// The rules every report shares: what a sale is worth, what it cost and how it was paid.
const test = require('node:test');
const assert = require('node:assert');
const f = require('../services/figures');

const near = (a, b) => assert.ok(Math.abs(a - b) < 0.006, `${a} is not ${b}`);
const products = f.productMap([{ barcode: 'A', cost_price: 80 }, { barcode: 'B', cost_price: 20 }]);

test('profit uses the cost saved on the sale, after discount, tax and delivery', () => {
    const s = f.saleFacts({
        total_amount: 260, discount_amount: 10, tax_breakdown: [{ name: 'VAT', amount: 31.3 }], delivery_info: { enabled: true, fee: 20 },
        items: [{ barcode: 'A', qty: 2, price: 100, unit_cost: 60 }, { barcode: 'B', qty: 1, price: 50 }]
    }, products);
    near(s.goods, 208.7); // 260 - 20 delivery - 31.30 tax
    near(s.cost, 140); // 2 x 60 saved on the line + 1 x 20 from the product
    near(s.lines.reduce((t, l) => t + l.profit, 0), s.profit);
});

test('a return takes back sales, tax and cost', () => {
    const s = f.saleFacts({ is_return: true, total_amount: -100, orig_tax_share: 0.13, items: [{ barcode: 'A', qty: 1, price: 100, unit_cost: 60 }] }, products);
    near(s.goods, -87);
    near(s.cost, -60);
});

test('payment parts add up to the sale', () => {
    assert.deepStrictEqual(f.paymentParts({ total_amount: 240, change_amount: 60, payment_splits: [{ method: 'cash', amount: 300 }] }), { cash: 240, momo: 0, card: 0, bank: 0, credit: 0 });
    assert.deepStrictEqual(f.paymentParts({ total_amount: 100, payment_splits: [{ method: 'cash', amount: 30 }] }), { cash: 30, momo: 0, card: 0, bank: 0, credit: 70 });
    assert.deepStrictEqual(f.paymentParts({ total_amount: 80, change_amount: 20, payment_method: 'cash' }), { cash: 80, momo: 0, card: 0, bank: 0, credit: 0 });
});

test('unfinished and deleted sales are not sales', () => {
    assert.ok(f.isSaleStatus('part-paid'));
    assert.ok(!f.isSaleStatus('pending'));
    assert.ok(!f.isSaleStatus('deleted'));
});
