// Tokenizer + recursive-descent parser for Gridsheet formulas (TASK.md section 4).
// A formula that does not parse is #SYNTAX!; the parser is depth-guarded so
// pathological nesting cannot crash the process.

import { MIN64, MAX64, lettersToCol } from './values';

export const MAX_COL = 702;
export const MAX_ROW = 100000;

export interface RefNode {
  col: number;
  row: number;
  absCol: boolean;
  absRow: boolean;
  ok: boolean; // false => off-board reference (ZZZ1, A0, A100001) -> #REF!
}

export type BinOp = '+' | '-' | '*' | '/' | '%' | '&' | '=' | '<>' | '<' | '<=' | '>' | '>=';

export type Node =
  | { k: 'int'; n: bigint; ok: boolean } // ok=false: literal beyond 64 bits -> #NUM!
  | { k: 'text'; s: string }
  | { k: 'bool'; b: boolean }
  | { k: 'ref'; ref: RefNode }
  | { k: 'range'; a: RefNode; b: RefNode }
  | { k: 'err'; e: '#REF!' } // produced by copy when a shifted reference leaves the board
  | { k: 'un'; e: Node }
  | { k: 'bin'; op: BinOp; l: Node; r: Node }
  | { k: 'func'; name: string; args: Node[] };

type Tok =
  | { tt: 'int'; s: string }
  | { tt: 'text'; s: string }
  | { tt: 'ref'; ref: RefNode }
  | { tt: 'bool'; b: boolean }
  | { tt: 'func'; name: string }
  | { tt: 'op'; s: string };

class SyntaxErr extends Error {}

const CMP_OPS = ['=', '<>', '<', '<=', '>', '>='];
const MAX_PARSE_DEPTH = 1000; // beyond this the formula is #SYNTAX! instead of a crash

function isLetter(c: string): boolean {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '"') {
      const end = src.indexOf('"', i + 1);
      if (end < 0) throw new SyntaxErr('open string');
      toks.push({ tt: 'text', s: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (isDigit(c)) {
      let j = i;
      while (j < n && isDigit(src[j])) j++;
      toks.push({ tt: 'int', s: src.slice(i, j) });
      i = j;
      continue;
    }
    if (isLetter(c) || c === '$') {
      const absCol = c === '$';
      if (absCol) i++;
      const L = i;
      while (i < n && isLetter(src[i])) i++;
      const letters = src.slice(L, i);
      if (letters.length === 0) throw new SyntaxErr('bad ref');
      let absRow = false;
      if (i < n && src[i] === '$') {
        absRow = true;
        i++;
      }
      const D = i;
      while (i < n && isDigit(src[i])) i++;
      const digits = src.slice(D, i);
      if (digits.length > 0) {
        const col = lettersToCol(letters);
        const row = parseInt(digits, 10);
        const ok = col >= 1 && col <= MAX_COL && row >= 1 && row <= MAX_ROW;
        toks.push({ tt: 'ref', ref: { col, row, absCol, absRow, ok } });
        continue;
      }
      if (absCol || absRow) throw new SyntaxErr('bad ref');
      if (i < n && src[i] === '(') {
        toks.push({ tt: 'func', name: letters.toUpperCase() });
        i++; // consume '('
        continue;
      }
      const up = letters.toUpperCase();
      if (up === 'TRUE') {
        toks.push({ tt: 'bool', b: true });
        continue;
      }
      if (up === 'FALSE') {
        toks.push({ tt: 'bool', b: false });
        continue;
      }
      throw new SyntaxErr('bare name');
    }
    const two = src.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=') {
      toks.push({ tt: 'op', s: two });
      i += 2;
      continue;
    }
    if ('+-*/%&=<>(),:'.indexOf(c) >= 0) {
      toks.push({ tt: 'op', s: c });
      i++;
      continue;
    }
    throw new SyntaxErr('bad char');
  }
  return toks;
}

export function parseFormula(body: string): Node | null {
  let toks: Tok[];
  try {
    toks = tokenize(body);
  } catch {
    return null;
  }
  let p = 0;
  let depth = 0;
  const isOp = (s: string): boolean => {
    const t = toks[p];
    return t !== undefined && t.tt === 'op' && t.s === s;
  };

  function parseExpr(): Node {
    return parseCmp();
  }

  // cmp is NOT associative: 'a=b=c' is #SYNTAX!
  function parseCmp(): Node {
    if (++depth > MAX_PARSE_DEPTH) throw new SyntaxErr('too deep');
    try {
      const l = parseCat();
      const t = toks[p];
      if (t !== undefined && t.tt === 'op' && CMP_OPS.indexOf(t.s) >= 0) {
        const op = t.s as BinOp;
        p++;
        const r = parseCat();
        const t2 = toks[p];
        if (t2 !== undefined && t2.tt === 'op' && CMP_OPS.indexOf(t2.s) >= 0) {
          throw new SyntaxErr('chained comparison');
        }
        return { k: 'bin', op, l, r };
      }
      return l;
    } finally {
      depth--;
    }
  }

  function parseCat(): Node {
    let l = parseAdd();
    while (isOp('&')) {
      p++;
      l = { k: 'bin', op: '&', l, r: parseAdd() };
    }
    return l;
  }

  function parseAdd(): Node {
    let l = parseMul();
    for (;;) {
      if (isOp('+')) {
        p++;
        l = { k: 'bin', op: '+', l, r: parseMul() };
      } else if (isOp('-')) {
        p++;
        l = { k: 'bin', op: '-', l, r: parseMul() };
      } else {
        return l;
      }
    }
  }

  function parseMul(): Node {
    let l = parseUnary();
    for (;;) {
      if (isOp('*')) {
        p++;
        l = { k: 'bin', op: '*', l, r: parseUnary() };
      } else if (isOp('/')) {
        p++;
        l = { k: 'bin', op: '/', l, r: parseUnary() };
      } else if (isOp('%')) {
        p++;
        l = { k: 'bin', op: '%', l, r: parseUnary() };
      } else {
        return l;
      }
    }
  }

  function parseUnary(): Node {
    if (isOp('-')) {
      p++;
      return { k: 'un', e: parseUnary() };
    }
    return parsePrimary();
  }

  function parsePrimary(): Node {
    if (++depth > MAX_PARSE_DEPTH) throw new SyntaxErr('too deep');
    try {
      const t = toks[p];
      if (t === undefined) throw new SyntaxErr('eof');
      p++;
      switch (t.tt) {
        case 'int': {
          const n = BigInt(t.s);
          return { k: 'int', n, ok: n >= MIN64 && n <= MAX64 };
        }
        case 'text':
          return { k: 'text', s: t.s };
        case 'bool':
          return { k: 'bool', b: t.b };
        case 'ref': {
          if (isOp(':')) {
            p++;
            const t2 = toks[p];
            if (t2 === undefined || t2.tt !== 'ref') throw new SyntaxErr('bad range');
            p++;
            return { k: 'range', a: t.ref, b: t2.ref };
          }
          return { k: 'ref', ref: t.ref };
        }
        case 'func': {
          const args: Node[] = [];
          if (isOp(')')) {
            p++;
            return { k: 'func', name: t.name, args };
          }
          for (;;) {
            args.push(parseExpr());
            if (isOp(',')) {
              p++;
              continue;
            }
            if (isOp(')')) {
              p++;
              return { k: 'func', name: t.name, args };
            }
            throw new SyntaxErr('bad args');
          }
        }
        default:
          if (t.tt === 'op' && t.s === '(') {
            const e = parseExpr();
            if (!isOp(')')) throw new SyntaxErr('missing )');
            p++;
            return e;
          }
          throw new SyntaxErr('unexpected token');
      }
    } finally {
      depth--;
    }
  }

  try {
    const e = parseExpr();
    if (p < toks.length) return null;
    return e;
  } catch (e) {
    if (e instanceof SyntaxErr) return null;
    throw e;
  }
}
