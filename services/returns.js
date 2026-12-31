/**
 * What a customer gets back for returned goods.
 *
 * Everything is worked out from the sale as it was recorded (its own prices, discount and total), never from
 * today's product prices, and the sale record itself is not touched. The sale's discount is shared across its
 * lines by value, in whole pesewas, so the shares add up to the discount exactly. A line is refunded by the
 * running quantity returned: the last piece returned takes whatever rounding is left, so returning a line in
 * several steps pays back exactly what returning it at once would.
 */
const { parseJson, deliveryOf } = require('./figures');

const cents = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100);
const milli = (v) => Math.round(Number(v || 0) * 1000); // quantities have up to 3 decimals
const money = (c) => Number((c / 100).toFixed(2));
const quantity = (m) => Number((m / 1000).toFixed(3));

class ReturnError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

/** Splits `amount` (whole pesewas) over `weights`; largest remainders get the odd pesewas, so it adds up exactly. */
function share(amount, weights) {
    const total = weights.reduce((s, w) => s + w, 0);
    if (amount <= 0 || total <= 0) return weights.map(() => 0);
    const parts = weights.map((w, i) => ({ i, base: Math.floor((amount * w) / total), rest: (amount * w) % total }));
    let left = amount - parts.reduce((s, p) => s + p.base, 0);
    for (const p of [...parts].sort((a, b) => b.rest - a.rest || a.i - b.i)) {
        if (left <= 0) break;
        if (weights[p.i] > 0) { p.base += 1; left -= 1; }
    }
    return parts.map(p => p.base);
}

/** Each line of the sale with its original price, its share of the discount and what was paid for it. */
function allocateSale(sale) {
    const raw = parseJson(sale.items, []);
    const items = Array.isArray(raw) ? raw : [];
    const lines = items.map((it, index) => {
        const qty = milli(it.qty ?? it.quantity);
        const price = Number(it.price ?? it.unit_price ?? 0) || 0;
        const gross = Math.max(0, cents((qty / 1000) * price));
        return { index, item: it, qty, price, gross, own: Math.min(gross, Math.max(0, cents(it.discount))) };
    });
    const paidForGoods = Math.max(0, cents(sale.total_amount) - cents(deliveryOf(sale.delivery_info)));
    const sum = (key) => lines.reduce((s, l) => s + l[key], 0);
    // A discount written on a line counts only if the total charged really took it off
    if (sum('gross') - sum('own') < paidForGoods) for (const l of lines) l.own = 0;
    const saleDiscount = Math.max(0, sum('gross') - sum('own') - paidForGoods);
    const parts = share(saleDiscount, lines.map(l => l.gross - l.own));
    lines.forEach((l, i) => { l.discount = l.own + parts[i]; l.net = l.gross - l.discount; });
    return { lines, gross: sum('gross'), discount: sum('discount'), net: sum('net') };
}

/** Refund, in pesewas, for `qty` more of a line that already has `returned` back. Quantities in thousandths. */
function refundFor(line, returned, qty) {
    if (!(line.qty > 0)) return 0;
    const upTo = (m) => Math.round((line.net * Math.min(line.qty, m)) / line.qty);
    return upTo(returned + qty) - upTo(returned);
}

/** The allocation plus what earlier returns already took back. */
function returnState(sale, priorReturns = []) {
    const state = allocateSale(sale);
    for (const l of state.lines) { l.returned = 0; l.refunded = 0; }
    state.refunded = 0;
    for (const r of priorReturns) {
        state.refunded += Math.abs(cents(r.total_amount));
        const items = parseJson(r.items, []);
        for (const it of Array.isArray(items) ? items : []) {
            let left = milli(it.qty);
            const own = Number.isInteger(it.sale_line) ? state.lines[it.sale_line] : null;
            // returns made before lines were numbered are matched by barcode, first line first
            const candidates = own && own.item.barcode === it.barcode ? [own] : state.lines.filter(l => l.item.barcode === it.barcode);
            for (const l of candidates) {
                const take = Math.min(left, l.qty - l.returned);
                if (take <= 0) continue;
                l.returned += take;
                l.refunded += it.refund_amount !== undefined ? cents(it.refund_amount) : Math.round((cents(Number(it.price || 0) * Number(it.qty || 0)) * take) / Math.max(1, milli(it.qty)));
                left -= take;
            }
        }
    }
    // Refunds made before discounts were shared may already have paid back more than their part
    state.left = Math.max(0, state.net - state.refunded);
    return state;
}

/**
 * Checks a return request and prices it. `request` is [{ barcode, qty, line? }]; `line` is the position on the
 * receipt, needed only when the same product is on it twice.
 */
function planReturn(sale, priorReturns, request) {
    const state = returnState(sale, priorReturns);
    const out = [];
    let left = state.left;
    for (const it of request) {
        const wanted = milli(it.qty);
        if (!it.barcode || !Number.isFinite(wanted) || wanted <= 0) throw new ReturnError('Invalid return item or quantity');
        const same = state.lines.filter(l => String(l.item.barcode) === String(it.barcode));
        if (!same.length) throw new ReturnError(`Item ${it.barcode} was not on receipt ${sale.receipt_number}`);
        const chosen = it.line === undefined || it.line === null ? same : same.filter(l => l.index === Number(it.line));
        if (!chosen.length) throw new ReturnError(`Item ${it.barcode} was not on that line of receipt ${sale.receipt_number}`);
        const open = chosen.reduce((s, l) => s + Math.max(0, l.qty - l.returned), 0);
        if (wanted > open) throw new ReturnError(`Cannot return ${quantity(wanted)} of ${chosen[0].item.name} (only ${quantity(open)} remaining)`);
        let need = wanted;
        for (const l of chosen) {
            const take = Math.min(need, l.qty - l.returned);
            if (take <= 0) continue;
            const refund = Math.min(left, refundFor(l, l.returned, take));
            const listed = Math.round((l.gross * Math.min(l.qty, l.returned + take)) / l.qty) - Math.round((l.gross * l.returned) / l.qty);
            left -= refund;
            l.returned += take; // the same line twice in one request must not be paid twice
            need -= take;
            out.push({ line: l, qty: quantity(take), listed: money(listed), refund: money(refund), discount: money(Math.max(0, listed - refund)) });
        }
    }
    const total = out.reduce((s, x) => s + cents(x.refund), 0);
    return { lines: out, refundTotal: money(total), discountTotal: money(out.reduce((s, x) => s + cents(x.discount), 0)), state };
}

/** What the return screens show for each line. */
function describe(sale, priorReturns) {
    const state = returnState(sale, priorReturns);
    return {
        gross: money(state.gross), discount: money(state.discount), net: money(state.net),
        refunded: money(state.refunded), refundable: money(state.left),
        lines: state.lines.map(l => ({
            line: l.index, barcode: l.item.barcode, name: l.item.name, unit: l.item.unit_name || l.item.unit || '',
            price: l.price, sold_qty: quantity(l.qty), returned_qty: quantity(l.returned), remaining_qty: quantity(Math.max(0, l.qty - l.returned)),
            gross: money(l.gross), discount: money(l.discount), net: money(l.net),
            refundable: money(Math.min(state.left, refundFor(l, l.returned, Math.max(0, l.qty - l.returned))))
        }))
    };
}

module.exports = { ReturnError, share, allocateSale, returnState, refundFor, planReturn, describe };
