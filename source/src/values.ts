// Gridsheet value model: 64-bit integers (BigInt), text, boolean, empty and error.
// Internal "range" values exist only transiently while evaluating function
// arguments; a range that reaches any other context (or a cell result) is #VALUE!.

export type ErrCode =
  | '#DIV/0!'
  | '#VALUE!'
  | '#NUM!'
  | '#CYCLE!'
  | '#NAME?'
  | '#ARGS!'
  | '#SYNTAX!'
  | '#REF!';

export interface RangeBox {
  c1: number;
  r1: number;
  c2: number;
  r2: number;
}

export type Value =
  | { t: 'i'; n: bigint }
  | { t: 's'; s: string }
  | { t: 'b'; b: boolean }
  | { t: 'z' }
  | { t: 'r'; box: RangeBox }
  | { t: 'e'; e: ErrCode };

export const MIN64: bigint = -(2n ** 63n);
export const MAX64: bigint = 2n ** 63n - 1n;

export function fmtValue(v: Value): string {
  switch (v.t) {
    case 'i':
      return v.n.toString();
    case 's':
      return v.s;
    case 'b':
      return v.b ? 'TRUE' : 'FALSE';
    case 'z':
      return '';
    case 'e':
      return v.e;
    case 'r':
      return '#VALUE!';
  }
}

// Bijective base-26: 1..26 -> A..Z, 27 -> AA, 702 -> ZZ, 703 -> AAA (off-board).
export function colLetters(col: number): string {
  let s = '';
  let c = col;
  while (c > 0) {
    const m = (c - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    c = Math.floor((c - 1) / 26);
  }
  return s;
}

export function lettersToCol(letters: string): number {
  const up = letters.toUpperCase();
  let c = 0;
  for (let i = 0; i < up.length; i++) {
    const d = up.charCodeAt(i) - 64;
    if (d < 1 || d > 26) return 0;
    c = c * 26 + d;
  }
  return c;
}
