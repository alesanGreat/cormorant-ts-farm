// Gridsheet: spreadsheet-style recalculation engine (Cormorant, TASK.md).
// Entry point: node dist/main.js --script <file> | --selftest

import * as fs from 'fs';
import { Engine } from './engine';
import { lettersToCol } from './values';
import { MAX_COL, MAX_ROW } from './parser';

interface ParsedRef {
  col: number;
  row: number;
}

// A board reference with optional '$' markers; must be inside the board.
function parseRefToken(tok: string): ParsedRef | null {
  const m = /^\$?([A-Za-z]+)\$?([0-9]+)$/.exec(tok);
  if (m === null) return null;
  const col = lettersToCol(m[1]);
  const row = parseInt(m[2], 10);
  if (col < 1 || col > MAX_COL || row < 1 || row > MAX_ROW) return null;
  return { col, row };
}

function cutTok(s: string): [string, string] {
  const m = /^(\S*)\s*([\s\S]*)$/.exec(s);
  return m === null ? ['', ''] : [m[1], m[2]];
}

export function runScriptLines(lines: string[]): string[] {
  const eng = new Engine();
  const out: string[] = [];
  for (let ln = 1; ln <= lines.length; ln++) {
    const raw = lines[ln - 1].trim();
    if (raw === '' || raw.charCodeAt(0) === 35) continue; // 35 = '#'
    const tok = cutTok(raw);
    const cmd = tok[0];
    const rest = tok[1];
    if (cmd === 'set') {
      const t = cutTok(rest);
      const ref = parseRefToken(t[0]);
      if (ref === null || t[1] === '' || !eng.applySet(ref.col, ref.row, t[1])) out.push('#ERROR ' + ln);
    } else if (cmd === 'clear') {
      const t = cutTok(rest);
      const ref = parseRefToken(t[0]);
      if (ref === null || t[1] !== '') out.push('#ERROR ' + ln);
      else eng.applyClear(ref.col, ref.row);
    } else if (cmd === 'copy') {
      const t1 = cutTok(rest);
      const t2 = cutTok(t1[1]);
      const a = parseRefToken(t1[0]);
      const b = parseRefToken(t2[0]);
      if (a === null || b === null || t2[1] !== '') out.push('#ERROR ' + ln);
      else eng.applyCopy(a.col, a.row, b.col, b.row);
    } else if (cmd === 'get') {
      const t = cutTok(rest);
      const spec = t[0];
      const parts = spec === '' ? [] : spec.split(':');
      const a = parts.length === 0 ? null : parseRefToken(parts[0]);
      if (spec === '' || t[1] !== '' || a === null || parts.length > 2) {
        out.push('#ERROR ' + ln);
      } else if (parts.length === 1) {
        out.push(eng.getValue(a.col, a.row));
      } else {
        const b = parseRefToken(parts[1]);
        if (b === null) out.push('#ERROR ' + ln);
        else out.push(eng.getRange(a.col, a.row, b.col, b.row));
      }
    } else if (cmd === 'deps') {
      const t = cutTok(rest);
      const ref = parseRefToken(t[0]);
      if (ref === null || t[1] !== '') out.push('#ERROR ' + ln);
      else out.push(eng.depsOf(ref.col, ref.row));
    } else if (cmd === 'eval') {
      if (rest === '' || rest.charCodeAt(0) !== 61) out.push('#ERROR ' + ln); // 61 = '='
      else out.push(eng.evalFormula(rest.slice(1)));
    } else {
      out.push('#ERROR ' + ln);
    }
  }
  return out;
}

function runScriptFile(path: string): number {
  let text: string;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch {
    console.error('cannot read script file: ' + path);
    return 2;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const out = runScriptLines(text.split(/\r\n|\n|\r/));
  if (out.length > 0) process.stdout.write(out.join('\n') + '\n');
  return 0;
}

// ---- selftest (TASK.md section 6) ---------------------------------------------

interface Case {
  name: string;
  lines: string[];
  want: string[];
}

const CASES: Case[] = [
  { name: 'int-basics', lines: ['set A1 5', 'set A2 -12', 'set A3 0', 'get A1', 'get A2', 'get A3'], want: ['5', '-12', '0'] },
  { name: 'int-64-min', lines: ['set A1 -9223372036854775808', 'get A1'], want: ['-9223372036854775808'] },
  { name: 'set-overflow-lit', lines: ['set A1 9223372036854775808', 'get A1'], want: ['#NUM!'] },
  { name: 'bool-text', lines: ['set A1 TRUE', 'set A2 false', 'set A3 "hola  mundo"', 'set A4 ""', 'get A1', 'get A2', 'get A3', 'get A4'], want: ['TRUE', 'FALSE', 'hola  mundo', ''] },
  { name: 'empty-get', lines: ['get A9'], want: [''] },
  { name: 'arith-empty-bool', lines: ['set A1 =A9+TRUE', 'set A2 =TRUE+FALSE', 'get A1', 'get A2'], want: ['1', '1'] },
  { name: 'arith-text', lines: ['set A1 ="x"+1', 'get A1'], want: ['#VALUE!'] },
  { name: 'overflow', lines: ['set A1 =9223372036854775807+1', 'set A2 =4611686018427387905*2', 'get A1', 'get A2'], want: ['#NUM!', '#NUM!'] },
  { name: 'div-mod-zero', lines: ['set A1 =5/0', 'set A2 =5%0', 'get A1', 'get A2'], want: ['#DIV/0!', '#DIV/0!'] },
  { name: 'div-mod-signs', lines: ['set A1 =-7/2', 'set A2 =-7%3', 'set A3 =7%-3', 'get A1', 'get A2', 'get A3'], want: ['-3', '-1', '1'] },
  { name: 'min-div-overflow', lines: ['set A1 -9223372036854775808', 'set B1 =A1/-1', 'set B2 =A1%-1', 'get B1', 'get B2'], want: ['#NUM!', '0'] },
  { name: 'unary', lines: ['set A1 =--5', 'set A2 =-TRUE', 'set A3 =-"x"', 'get A1', 'get A2', 'get A3'], want: ['5', '-1', '#VALUE!'] },
  { name: 'concat', lines: ['set A1 =1&2', 'set A2 =TRUE&"x"&A9', 'set A3 ="a"&5&FALSE', 'get A1', 'get A2', 'get A3'], want: ['12', 'TRUEx', 'a5FALSE'] },
  { name: 'cmp', lines: ['set A1 =2>1', 'set A2 ="a"<"b"', 'set A3 =1="1"', 'set A4 =TRUE=1', 'set A5 =A9=0', 'set A6 =2<>2', 'set A7 ="b">="a"', 'set A8 =1>"a"', 'get A1', 'get A2', 'get A3', 'get A4', 'get A5', 'get A6', 'get A7', 'get A8'], want: ['TRUE', 'TRUE', '#VALUE!', 'TRUE', 'TRUE', 'FALSE', 'TRUE', '#VALUE!'] },
  { name: 'cmp-bool-empty', lines: ['set A1 =TRUE>A9', 'get A1'], want: ['TRUE'] },
  { name: 'cmp-nonassoc', lines: ['set A1 =1=1=1', 'get A1'], want: ['#SYNTAX!'] },
  { name: 'err-order', lines: ['set A1 =1/0+"x"', 'set A2 ="x"+2', 'set A3 =1+1/0', 'set A4 ="x"+1/0', 'get A1', 'get A2', 'get A3', 'get A4'], want: ['#DIV/0!', '#VALUE!', '#DIV/0!', '#DIV/0!'] },
  { name: 'if-lazy', lines: ['set A1 =IF(1,5,1/0)', 'set A2 =IF(0,1/0,7)', 'get A1', 'get A2'], want: ['5', '7'] },
  { name: 'if-two-args', lines: ['set A1 =IF(0,9)', 'set A2 =IF(3,9)', 'get A1', 'get A2'], want: ['', '9'] },
  { name: 'if-cond', lines: ['set A1 =IF("x",1,2)', 'set A2 =IF(1/0,1,2)', 'set A3 =IF(A9,1,2)', 'get A1', 'get A2', 'get A3'], want: ['#VALUE!', '#DIV/0!', '2'] },
  { name: 'if-arity-nested', lines: ['set A1 =IF(1)', 'set A2 =IF(1,IF(0,1/0,42))', 'get A1', 'get A2'], want: ['#ARGS!', '42'] },
  { name: 'abs', lines: ['set A1 =ABS(-5)', 'set A3 =ABS("x")', 'get A1', 'get A3'], want: ['5', '#VALUE!'] },
  { name: 'abs-min-arity', lines: ['set A1 -9223372036854775808', 'set B1 =ABS(A1)', 'set B2 =ABS(1,2)', 'get B1', 'get B2'], want: ['#NUM!', '#ARGS!'] },
  { name: 'name-syntax', lines: ['set A1 =FOO(1)', 'set A2 =1+', 'set A3 =(1', 'set A4 =1 2', 'set A5 ="abc', 'set A6 =ABC', 'get A1', 'get A2', 'get A3', 'get A4', 'get A5', 'get A6'], want: ['#NAME?', '#SYNTAX!', '#SYNTAX!', '#SYNTAX!', '#SYNTAX!', '#SYNTAX!'] },
  { name: 'ref-off-board', lines: ['set A1 =ZZZ1+1', 'set A2 =A0', 'set A3 =A100001', 'get A1', 'get A2', 'get A3'], want: ['#REF!', '#REF!', '#REF!'] },
  { name: 'cycle-pair', lines: ['set A1 =B1', 'set B1 =A1', 'get A1', 'get B1'], want: ['#CYCLE!', '#CYCLE!'] },
  { name: 'cycle-self', lines: ['set A1 =A1+1', 'get A1'], want: ['#CYCLE!'] },
  { name: 'cycle-third', lines: ['set A1 =B1', 'set B1 =A1', 'set C1 =A1+1', 'get C1'], want: ['#CYCLE!'] },
  { name: 'cycle-break', lines: ['set A1 =B1', 'set B1 =A1', 'set C1 =A1+1', 'set B1 7', 'get A1', 'get C1'], want: ['7', '8'] },
  { name: 'copy-mixed-abs', lines: ['set A1 =A1+$A$1+A$1+$A1', 'copy A1 B2', 'deps B2'], want: ['A1 A2 B1 B2'] },
  { name: 'copy-rel', lines: ['set A1 10', 'set B1 =A1*2', 'copy B1 C1', 'get C1'], want: ['40'] },
  { name: 'copy-shift', lines: ['set F1 3', 'set F2 =F1+1', 'copy F2 G3', 'get G3'], want: ['1'] },
  { name: 'copy-range', lines: ['set A1 1', 'set A2 2', 'set B1 10', 'set B2 20', 'set C3 5', 'set C1 =SUM(A1:B2)', 'copy C1 D2', 'get D2'], want: ['25'] },
  { name: 'copy-out', lines: ['set Z1 =A1', 'copy Z1 Y1', 'get Y1', 'deps Y1'], want: ['#REF!', '-'] },
  { name: 'copy-lit-empty', lines: ['set H1 42', 'copy H1 H2', 'copy H9 H8', 'get H2', 'get H8'], want: ['42', ''] },
  { name: 'copy-value-not-linked', lines: ['set A1 5', 'copy A1 B1', 'set A1 7', 'get B1'], want: ['5'] },
  { name: 'range-aggs', lines: ['set A1 1', 'set A2 2', 'set B1 "x"', 'set B2 TRUE', 'set E1 =SUM(A1:C2)', 'set E2 =COUNT(A1:C2)', 'set E3 =MIN(A1:C2)', 'set E4 =MAX(A1:C2)', 'get E1', 'get E2', 'get E3', 'get E4'], want: ['3', '2', '1', '2'] },
  { name: 'range-self-cycle', lines: ['set C1 =SUM(A1:C2)', 'set C2 =COUNT(A1:C2)', 'set D1 =MAX(A1:C2)', 'get C1', 'get C2', 'get D1'], want: ['#CYCLE!', '#CYCLE!', '#CYCLE!'] },
  { name: 'range-error', lines: ['set A1 1', 'set B1 =1/0', 'set C1 =SUM(A1:B1)', 'get C1'], want: ['#DIV/0!'] },
  { name: 'range-outside-func', lines: ['set A1 1', 'set C1 =A1:B2', 'set D1 =1+(A1:B2)', 'get C1', 'get D1'], want: ['#VALUE!', '#VALUE!'] },
  { name: 'agg-scalars', lines: ['set C1 =SUM(1,"x")', 'set C2 =SUM(1,TRUE)', 'set C3 =COUNT(1,TRUE,A9)', 'get C1', 'get C2', 'get C3'], want: ['#VALUE!', '2', '3'] },
  { name: 'sum-overflow', lines: ['set A1 9223372036854775807', 'set A2 1', 'set B1 =SUM(A1:A2)', 'get B1'], want: ['#NUM!'] },
  { name: 'range-normalize', lines: ['set A1 1', 'set C1 2', 'set E1 =SUM(C1:A1)', 'get E1'], want: ['3'] },
  { name: 'min-empty-noargs', lines: ['set B1 =MIN(X1:Y2)', 'set B2 =SUM()', 'set B3 =COUNT()', 'get B1', 'get B2', 'get B3'], want: ['0', '0', '0'] },
  { name: 'range-bad-corner', lines: ['set B1 =SUM(A1:ZZZ1)', 'get B1'], want: ['#REF!'] },
  { name: 'func-ci-nested', lines: ['set B1 =sum(1,2)', 'set B2 =SUM(1,ABS(-2))', 'get B1', 'get B2'], want: ['3', '3'] },
  { name: 'get-range', lines: ['set A1 1', 'set B1 "x"', 'set A2 TRUE', 'get A1:B2', 'get B2:A1'], want: ['1,x,TRUE,', '1,x,TRUE,'] },
  { name: 'deps-range', lines: ['set A1 =SUM(B1:C2)+D5', 'deps A1'], want: ['B1 B2 C1 C2 D5'] },
  { name: 'deps-none', lines: ['set A2 =1+2', 'deps A2', 'deps A9', 'set A3 5', 'deps A3'], want: ['-', '-', '-'] },
  { name: 'deps-dedup-order', lines: ['set A4 =B1+B1+B$1', 'deps A4', 'set A5 =C2+B1+A1', 'deps A5'], want: ['B1', 'A1 B1 C2'] },
  { name: 'deps-off-board', lines: ['set A1 =ZZZ1', 'deps A1'], want: ['ZZZ1'] },
  { name: 'cmd-errors', lines: ['set A1 05', 'set A1 "x', 'set A1', 'get A0', 'get ZZZ1', 'get A1 B1', 'deps A1:B2', 'eval 1+2', 'foo bar'], want: ['#ERROR 1', '#ERROR 2', '#ERROR 3', '#ERROR 4', '#ERROR 5', '#ERROR 6', '#ERROR 7', '#ERROR 8', '#ERROR 9'] },
  { name: 'cmd-errors-2', lines: ['set A1 1 2', 'set A1 true-ish', 'set A1 "a"b"', 'clear', 'copy A1', 'get'], want: ['#ERROR 1', '#ERROR 2', '#ERROR 3', '#ERROR 4', '#ERROR 5', '#ERROR 6'] },
  { name: 'line-numbers', lines: ['', '# comment', 'set A1 05'], want: ['#ERROR 3'] },
  { name: 'eval-cmd', lines: ['set A1 5', 'eval =A1*2', 'eval =5', 'eval =1+', 'eval =ZZZ1', 'get A1'], want: ['10', '5', '#SYNTAX!', '#REF!', '5'] },
  { name: 'eval-follows-updates', lines: ['set A1 2', 'eval =A1*3', 'set A1 5', 'eval =A1*3'], want: ['6', '15'] },
  { name: 'clear-effects', lines: ['set A1 5', 'set B1 =A1*2', 'clear A1', 'get A1', 'get B1'], want: ['', '0'] },
  { name: 'deps-after-clear', lines: ['set A1 =B1+1', 'clear A1', 'deps A1'], want: ['-'] },
  { name: 'replace-formula', lines: ['set A1 5', 'set B1 5', 'set C1 =A1+B1', 'get C1', 'set C1 =A1*2', 'set B1 100', 'get C1'], want: ['10', '10'] },
  { name: 'propagate-update', lines: ['set A1 5', 'set B1 =A1*2', 'set A1 7', 'get B1'], want: ['14'] },
  { name: 'case-refs', lines: ['set a1 5', 'get A1', 'set $B$2 =a1', 'get B2'], want: ['5', '5'] },
  { name: 'formula-spaces', lines: ['set A1 = 1 + 2 ', 'get A1'], want: ['3'] },
];

function selftest(): number {
  const t0 = Date.now();
  let ok = 0;
  const fails: string[] = [];
  for (const c of CASES) {
    let got: string[];
    try {
      got = runScriptLines(c.lines);
    } catch (e) {
      got = ['EXCEPTION: ' + String(e)];
    }
    if (got.length === c.want.length && got.every((v, i) => v === c.want[i])) ok++;
    else fails.push(c.name + ': got [' + got.join(' | ') + '] want [' + c.want.join(' | ') + ']');
  }

  // Deep chain: 20000 cells, one dependency level each, no stack overflow.
  const chain: string[] = ['set A1 1'];
  for (let i = 2; i <= 20000; i++) chain.push('set A' + i + ' =A' + (i - 1) + '+1');
  chain.push('get A20000');
  chain.push('get A15000');
  const tc = Date.now();
  const chainOut = runScriptLines(chain);
  const chainMs = Date.now() - tc;
  if (chainOut.length === 2 && chainOut[0] === '20000' && chainOut[1] === '15000') ok++;
  else fails.push('chain-20000: got [' + chainOut.join(' | ') + ']');

  // Performance (TASK.md section 7): 20000 sets + 2000 gets in under 2 s.
  const perf: string[] = chain.slice(0, chain.length - 2);
  for (let i = 0; i < 2000; i++) perf.push(i % 2 === 0 ? 'get A19999' : 'get A42');
  const tp = Date.now();
  const perfOut = runScriptLines(perf);
  const perfMs = Date.now() - tp;
  const perfOk =
    perfOut.length === 2000 &&
    perfOut[0] === '19999' &&
    perfOut[1] === '42' &&
    perfOut[1998] === '19999' &&
    perfOut[1999] === '42' &&
    perfMs < 2000;
  if (perfOk) ok++;
  else fails.push('perf-20000x2000: len=' + perfOut.length + ' first=' + perfOut[0] + ' ms=' + perfMs);

  const totalMs = Date.now() - t0;
  for (const f of fails) console.log('FAILED: ' + f);
  console.log(
    'SELFTEST ok=' + ok + ' fail=' + fails.length + ' time=' + totalMs + 'ms' +
    ' chain=' + chainMs + 'ms perf=' + perfMs + 'ms'
  );
  console.log(fails.length === 0 ? 'SELFTEST PASSED' : 'SELFTEST FAILED');
  return fails.length === 0 ? 0 : 1;
}

function main(): void {
  const args: string[] = process.argv.slice(2);
  if (args[0] === '--selftest') {
    process.exit(selftest());
  }
  if (args[0] === '--script' && args.length >= 2) {
    process.exit(runScriptFile(args[1]));
  }
  console.error('usage: node main.js --script <file> | --selftest');
  process.exit(2);
}

main();
