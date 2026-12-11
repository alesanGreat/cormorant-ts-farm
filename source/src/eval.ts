// Iterative (stack machine) evaluation of a parsed formula. No recursion:
// neither dependency depth nor AST depth can overflow the call stack.
// TASK.md section 4 semantics: coercions, error propagation (left to right),
// lazy IF, aggregating functions over ranges.

import { Node } from './parser';
import { Value, ErrCode, MIN64, MAX64, RangeBox } from './values';

export type ReadCell = (col: number, row: number) => Value;

type NumOrErr = { t: 'i'; n: bigint } | { t: 'e'; e: ErrCode };

type ErrVal = { t: 'e'; e: ErrCode };
const EMPTY: Value = { t: 'z' };
const ERR_VALUE: ErrVal = { t: 'e', e: '#VALUE!' };
const ERR_NUM: ErrVal = { t: 'e', e: '#NUM!' };
const ERR_DIV0: ErrVal = { t: 'e', e: '#DIV/0!' };
const ERR_REF: ErrVal = { t: 'e', e: '#REF!' };
const ERR_ARGS: ErrVal = { t: 'e', e: '#ARGS!' };
const ERR_NAME: ErrVal = { t: 'e', e: '#NAME?' };

// Arithmetic coercion: int->int, empty->0, boolean->1/0, text/range->#VALUE!.
function toNum(v: Value): NumOrErr {
  if (v.t === 'i') return v;
  if (v.t === 'z') return { t: 'i', n: 0n };
  if (v.t === 'b') return { t: 'i', n: v.b ? 1n : 0n };
  if (v.t === 'e') return v;
  return ERR_VALUE;
}

function toInt(v: Value): bigint {
  if (v.t === 'i') return v.n;
  if (v.t === 'b') return v.b ? 1n : 0n;
  return 0n; // empty
}

// Concatenation coercion; null for range (errors are handled by callers first).
function toStr(v: Value): string | null {
  if (v.t === 's') return v.s;
  if (v.t === 'i') return v.n.toString();
  if (v.t === 'b') return v.b ? 'TRUE' : 'FALSE';
  if (v.t === 'z') return '';
  return null;
}

interface AggAcc {
  sum: bigint;
  min: bigint | null;
  max: bigint | null;
  count: bigint;
}

function aggInt(name: string, acc: AggAcc, n: bigint): void {
  if (name === 'SUM') acc.sum += n;
  else if (name === 'COUNT') acc.count++;
  else {
    if (acc.min === null || n < acc.min) acc.min = n;
    if (acc.max === null || n > acc.max) acc.max = n;
  }
}

// Aggregate over a range box: only integer cells count (empty/text/bool are
// ignored); the first error cell in row-major order aborts with that error.
function aggBox(name: string, acc: AggAcc, box: RangeBox, read: ReadCell): Value | null {
  for (let r = box.r1; r <= box.r2; r++) {
    for (let c = box.c1; c <= box.c2; c++) {
      const v = read(c, r);
      if (v.t === 'e') return v;
      if (v.t === 'i') aggInt(name, acc, v.n);
    }
  }
  return null;
}

function aggFinal(name: string, acc: AggAcc): Value {
  if (name === 'SUM') return acc.sum >= MIN64 && acc.sum <= MAX64 ? { t: 'i', n: acc.sum } : ERR_NUM;
  if (name === 'COUNT') return { t: 'i', n: acc.count };
  if (name === 'MIN') return { t: 'i', n: acc.min === null ? 0n : acc.min };
  return { t: 'i', n: acc.max === null ? 0n : acc.max }; // MAX
}

type Task =
  | { c: 'node'; n: Node }
  | { c: 'un' }
  | { c: 'bin'; op: string }
  | { c: 'if'; a: Node; b: Node | null }
  | { c: 'abs' }
  | { c: 'agg'; name: string; args: Node[]; i: number; phase: 0 | 1; acc: AggAcc };

function pushNode(n: Node, tasks: Task[], vals: Value[], read: ReadCell): void {
  switch (n.k) {
    case 'int':
      vals.push(n.ok ? { t: 'i', n: n.n } : ERR_NUM);
      break;
    case 'text':
      vals.push({ t: 's', s: n.s });
      break;
    case 'bool':
      vals.push({ t: 'b', b: n.b });
      break;
    case 'err':
      vals.push({ t: 'e', e: n.e });
      break;
    case 'ref':
      vals.push(n.ref.ok ? read(n.ref.col, n.ref.row) : ERR_REF);
      break;
    case 'range': {
      if (!n.a.ok || !n.b.ok) {
        vals.push(ERR_REF);
        break;
      }
      const box: RangeBox = {
        c1: Math.min(n.a.col, n.b.col),
        c2: Math.max(n.a.col, n.b.col),
        r1: Math.min(n.a.row, n.b.row),
        r2: Math.max(n.a.row, n.b.row),
      };
      vals.push({ t: 'r', box });
      break;
    }
    case 'un':
      tasks.push({ c: 'un' }, { c: 'node', n: n.e });
      break;
    case 'bin':
      tasks.push({ c: 'bin', op: n.op }, { c: 'node', n: n.r }, { c: 'node', n: n.l });
      break;
    case 'func': {
      if (n.name === 'IF') {
        if (n.args.length !== 2 && n.args.length !== 3) {
          vals.push(ERR_ARGS);
          break;
        }
        tasks.push({ c: 'if', a: n.args[1], b: n.args.length === 3 ? n.args[2] : null });
        tasks.push({ c: 'node', n: n.args[0] });
      } else if (n.name === 'ABS') {
        if (n.args.length !== 1) {
          vals.push(ERR_ARGS);
          break;
        }
        tasks.push({ c: 'abs' }, { c: 'node', n: n.args[0] });
      } else if (n.name === 'SUM' || n.name === 'MIN' || n.name === 'MAX' || n.name === 'COUNT') {
        tasks.push({ c: 'agg', name: n.name, args: n.args, i: 0, phase: 0, acc: { sum: 0n, min: null, max: null, count: 0n } });
      } else {
        vals.push(ERR_NAME);
      }
      break;
    }
  }
}

function cmpBig(a: bigint, b: bigint, op: string): boolean {
  if (op === '=') return a === b;
  if (op === '<>') return a !== b;
  if (op === '<') return a < b;
  if (op === '<=') return a <= b;
  if (op === '>') return a > b;
  return a >= b;
}

function cmpStr(a: string, b: string, op: string): boolean {
  if (op === '=') return a === b;
  if (op === '<>') return a !== b;
  if (op === '<') return a < b;
  if (op === '<=') return a <= b;
  if (op === '>') return a > b;
  return a >= b;
}

// Binary operator: error operands win (left first), then coercions (left first).
function applyBin(op: string, l: Value, r: Value): Value {
  if (l.t === 'e') return l;
  if (r.t === 'e') return r;
  if (op === '+' || op === '-' || op === '*' || op === '/' || op === '%') {
    const ln = toNum(l);
    if (ln.t === 'e') return ln;
    const rn = toNum(r);
    if (rn.t === 'e') return rn;
    const a = ln.n;
    const b = rn.n;
    if ((op === '/' || op === '%') && b === 0n) return ERR_DIV0;
    const res = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : a % b;
    return res >= MIN64 && res <= MAX64 ? { t: 'i', n: res } : ERR_NUM;
  }
  if (op === '&') {
    const ls = toStr(l);
    if (ls === null) return ERR_VALUE;
    const rs = toStr(r);
    if (rs === null) return ERR_VALUE;
    return { t: 's', s: ls + rs };
  }
  const lNum = l.t === 'i' || l.t === 'z' || l.t === 'b';
  const rNum = r.t === 'i' || r.t === 'z' || r.t === 'b';
  if (lNum && rNum) return { t: 'b', b: cmpBig(toInt(l), toInt(r), op) };
  if (l.t === 's' && r.t === 's') return { t: 'b', b: cmpStr(l.s, r.s, op) };
  return ERR_VALUE;
}

export function evalNode(root: Node, read: ReadCell): Value {
  const vals: Value[] = [];
  const tasks: Task[] = [{ c: 'node', n: root }];
  while (tasks.length > 0) {
    const t = tasks.pop()!;
    if (t.c === 'node') {
      pushNode(t.n, tasks, vals, read);
      continue;
    }
    if (t.c === 'un') {
      const v = toNum(vals.pop()!);
      if (v.t === 'e') vals.push(v);
      else {
        const res = -v.n;
        vals.push(res >= MIN64 && res <= MAX64 ? { t: 'i', n: res } : ERR_NUM);
      }
    } else if (t.c === 'bin') {
      const r = vals.pop()!;
      const l = vals.pop()!;
      vals.push(applyBin(t.op, l, r));
    } else if (t.c === 'if') {
      // lazy: only the chosen branch is evaluated
      const cv = toNum(vals.pop()!);
      if (cv.t === 'e') vals.push(cv);
      else if (cv.n !== 0n) tasks.push({ c: 'node', n: t.a });
      else if (t.b !== null) tasks.push({ c: 'node', n: t.b });
      else vals.push(EMPTY);
    } else if (t.c === 'abs') {
      const v = toNum(vals.pop()!);
      if (v.t === 'e') vals.push(v);
      else {
        const x = v.n < 0n ? -v.n : v.n;
        vals.push(x <= MAX64 ? { t: 'i', n: x } : ERR_NUM);
      }
    } else {
      // aggregate: SUM/MIN/MAX/COUNT
      if (t.phase === 1) {
        const v = vals.pop()!;
        let err: Value | null;
        if (v.t === 'e') err = v;
        else if (v.t === 'r') err = aggBox(t.name, t.acc, v.box, read);
        else if (v.t === 's') err = ERR_VALUE;
        else {
          const nv = toNum(v);
          if (nv.t === 'e') err = nv;
          else {
            aggInt(t.name, t.acc, nv.n);
            err = null;
          }
        }
        if (err !== null) {
          vals.push(err);
          continue;
        }
        t.phase = 0;
        t.i++;
      }
      let done = false;
      while (!done) {
        if (t.i >= t.args.length) {
          vals.push(aggFinal(t.name, t.acc));
          done = true;
          continue;
        }
        const arg = t.args[t.i];
        if (arg.k === 'range') {
          if (!arg.a.ok || !arg.b.ok) {
            vals.push(ERR_REF);
            done = true;
            continue;
          }
          const box: RangeBox = {
            c1: Math.min(arg.a.col, arg.b.col),
            c2: Math.max(arg.a.col, arg.b.col),
            r1: Math.min(arg.a.row, arg.b.row),
            r2: Math.max(arg.a.row, arg.b.row),
          };
          const err = aggBox(t.name, t.acc, box, read);
          if (err !== null) {
            vals.push(err);
            done = true;
            continue;
          }
          t.i++;
        } else {
          t.phase = 1;
          tasks.push(t);
          tasks.push({ c: 'node', n: arg });
          done = true;
        }
      }
    }
  }
  const res = vals.pop()!;
  return res.t === 'r' ? ERR_VALUE : res;
}
