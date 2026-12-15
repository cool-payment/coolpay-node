import { describe, expect, it } from 'vitest';
import { buildCheckoutItems } from '../src/index.js';

describe('buildCheckoutItems', () => {
  const lines = [
    { name: 'Kue lapis legit', qty: 1, price: 180000 },
    { name: 'Bolu pandan', qty: 2, price: 35000 },
  ];

  it('keeps the lines when they add up with the shipping fee', () => {
    expect(buildCheckoutItems(lines, 254500, 4500, 'Pesanan #KS-0412')).toEqual(lines);
    expect(buildCheckoutItems(lines, 250000, 0, 'Pesanan #KS-0412')).toEqual(lines);
  });

  it('collapses to one line when a discount makes the lines not add up', () => {
    expect(buildCheckoutItems(lines, 229500, 4500, 'Pesanan #KS-0412')).toEqual([
      { name: 'Pesanan #KS-0412', qty: 1, price: 225000 },
    ]);
  });

  it('collapses when a tax or fee is added on top', () => {
    expect(buildCheckoutItems(lines, 277500, 0, 'Pesanan #9')).toEqual([{ name: 'Pesanan #9', qty: 1, price: 277500 }]);
  });

  it.each([
    ['no lines', []],
    ['a fractional price', [{ name: 'A', qty: 1, price: 10000.5 }]],
    ['a fractional qty', [{ name: 'A', qty: 0.5, price: 20000 }]],
    ['qty 0', [{ name: 'A', qty: 0, price: 10000 }, { name: 'B', qty: 1, price: 10000 }]],
    ['a negative price (discount line)', [{ name: 'A', qty: 1, price: 15000 }, { name: 'Diskon', qty: 1, price: -5000 }]],
    ['qty above 10,000', [{ name: 'A', qty: 10001, price: 1 }]],
    ['an empty name', [{ name: '   ', qty: 1, price: 10000 }]],
    ['101 lines', Array.from({ length: 101 }, () => ({ name: 'A', qty: 1, price: 100 }))],
  ])('collapses with %s', (_label, input) => {
    const amount = input.length === 101 ? 10100 : 10000;
    expect(buildCheckoutItems(input as never, amount, 0, 'Pesanan #1')).toEqual([
      { name: 'Pesanan #1', qty: 1, price: amount },
    ]);
  });

  it('cleans names, cuts them to 120 UTF-16 units without splitting an emoji, and keeps only HTTPS images', () => {
    const long = `  ${'e'.repeat(119)}😀😀 `;
    const result = buildCheckoutItems(
      [
        { name: long, qty: 1, price: 4000, image_url: 'https://cdn.example/a.png' },
        { name: `${'f'.repeat(118)}😀x`, qty: 1, price: 3000 },
        { name: '\u202eKue\u0000 \ud800lapis\u2066', qty: 1, price: 2000, image_url: 'http://cdn.example/b.png' },
        { name: 'B', qty: 1, price: 500, image_url: 'https://user:pw@cdn.example/b.png' },
        { name: 'C', qty: 1, price: 500, image_url: `https://cdn.example/${'c'.repeat(2048)}` },
      ],
      10000,
      0,
      'Pesanan #1',
    );
    expect(result[0]!.name).toBe('e'.repeat(119));
    expect(result[0]!.image_url).toBe('https://cdn.example/a.png');
    expect(result[1]!.name).toBe(`${'f'.repeat(118)}😀`);
    expect(result[1]!.name.length).toBe(120);
    expect(result[2]).toEqual({ name: 'Kue \ufffdlapis', qty: 1, price: 2000 });
    expect(result[3]).toEqual({ name: 'B', qty: 1, price: 500 });
    expect(result[4]).toEqual({ name: 'C', qty: 1, price: 500 });
  });

  it('does not mutate the input lines', () => {
    const input = [{ name: '  A  ', qty: 1, price: 10000 }];
    buildCheckoutItems(input, 10000, 0, 'X');
    expect(input).toEqual([{ name: '  A  ', qty: 1, price: 10000 }]);
  });

  it('returns a zero-price line when the whole amount is shipping', () => {
    expect(buildCheckoutItems([], 15000, 15000, 'Pesanan #2')).toEqual([{ name: 'Pesanan #2', qty: 1, price: 0 }]);
  });

  it('refuses amounts it cannot turn into a valid line', () => {
    expect(() => buildCheckoutItems(lines, 10000.5, 0, 'X')).toThrow(RangeError);
    expect(() => buildCheckoutItems(lines, 10000, 20000, 'X')).toThrow(/shippingFee/);
    expect(() => buildCheckoutItems(lines, 10000, -1, 'X')).toThrow(RangeError);
    expect(() => buildCheckoutItems(lines, 10000, 0, '  ')).toThrow(/fallbackName/);
  });
});
