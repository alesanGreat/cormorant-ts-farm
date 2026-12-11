// Gridsheet engine: cell store, static dependency graph, dirty propagation and
// iterative Tarjan-SCC recalculation. Nothing is evaluated eagerly and nothing
// recurses, so chains of any depth (20k+ cells) recalculate without touching
// the call stack (TASK.md sections 4-7).
//
// Model:
// - Each formula cell stores its AST plus depKeys: the expanded list of board
//   cells it references (ranges expanded cell by cell). rev maps each cell to
//   the set of cells that depend on it.
// - set/clear/copy update a cell, update its edges and BFS-mark the cell plus
//   every transitive dependent as dirty.
// - get/eval call flush(requested): an iterative Tarjan SCC pass restricted to
//   the dirty cells reachable from the requested cells. Tarjan emits SCCs in
//   dependency order, so each cell is evaluated only after everything it reads
//   is already resolved. A non-trivial SCC (or a self edge) is a cycle: all of
//   its members become #CYCLE!; their dependents then propagate it normally.

import { Node, RefNode, parseFormula, MAX_COL, MAX_ROW } from './parser';
import { Value, fmtValue, colLetters, MIN64, MAX64 } from './values';
import { evalNode } from './eval';

const ROWS = 100000;

function key(col: number, row: number): number {
  return (col - 1) * ROWS + (row - 1);
}

interface Cell {
  kind: 'empty' | 'lit' | 'formula';
  lit?: Value; // literal cells
  ast?: Node | null; // formula cells; null = formula that failed to parse (#SYNTAX!)
  depKeys?: number[]; // formula cells: expanded static references
  val?: Value; // cached value once clean
}

const EMPTY_VAL: Value = { t: 'z' };
const CYCLE_VAL: Value = { t: 'e', e: '#CYCLE!' };
const SYNTAX_VAL: Value = { t: 'e', e: '#SYNTAX!' };

function walkNodes(root: Node, f: (n: Node) => void): void {
  const st: Node[] = [root];
  while (st.length > 0) {
    const x = st.pop()!;
    f(x);
    if (x.k === 'un') st.push(x.e);
    else if (x.k === 'bin') {
      st.push(x.l);
      st.push(x.r);
    } else if (x.k === 'func') {
      for (const a of x.args) st.push(a);
    }
  }
}

// Expanded static dependencies (board cells only; off-board refs have no cell).
function collectDepKeys(ast: Node): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  const add = (c: number, r: number): void => {
    const k = key(c, r);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  };
  walkNodes(ast, n => {
    if (n.k === 'ref' && n.ref.ok) add(n.ref.col, n.ref.row);
    else if (n.k === 'range' && n.a.ok && n.b.ok) {
      const c1 = Math.min(n.a.col, n.b.col);
      const c2 = Math.max(n.a.col, n.b.col);
      const r1 = Math.min(n.a.row, n.b.row);
      const r2 = Math.max(n.a.row, n.b.row);
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) add(c, r);
    }
  });
  return out;
}

// copy: shift references by (dc, dr) unless the part is absolute ($). A
// reference that leaves the board becomes a literal #REF! node. Off-board
// references in the source formula are copied unchanged.
function shiftRef(r: RefNode, dc: number, dr: number): RefNode | null {
  if (!r.ok) return r;
  const c = r.absCol ? r.col : r.col + dc;
  const w = r.absRow ? r.row : r.row + dr;
  if (c < 1 || c > MAX_COL || w < 1 || w > MAX_ROW) return null;
  return { col: c, row: w, absCol: r.absCol, absRow: r.absRow, ok: true };
}

function shiftAst(n: Node, dc: number, dr: number): Node {
  switch (n.k) {
    case 'ref': {
      const s = shiftRef(n.ref, dc, dr);
      return s === null ? { k: 'err', e: '#REF!' } : { k: 'ref', ref: s };
    }
    case 'range': {
      const a = shiftRef(n.a, dc, dr);
      const b = shiftRef(n.b, dc, dr);
      return a === null || b === null ? { k: 'err', e: '#REF!' } : { k: 'range', a, b };
    }
    case 'un':
      return { k: 'un', e: shiftAst(n.e, dc, dr) };
    case 'bin':
      return { k: 'bin', op: n.op, l: shiftAst(n.l, dc, dr), r: shiftAst(n.r, dc, dr) };
    case 'func':
      return { k: 'func', name: n.name, args: n.args.map(a => shiftAst(a, dc, dr)) };
    default:
      return n;
  }
}

export class Engine {
  private cells = new Map<number, Cell>();
  private rev = new Map<number, Set<number>>();
  private dirty = new Set<number>();

  // ---- content --------------------------------------------------------------
  // Returns false when the content is none of the four allowed types.
  applySet(col: number, row: number, content: string): boolean {
    if (/^-?(0|[1-9][0-9]*)$/.test(content)) {
      const n = BigInt(content);
      const lit: Value = n >= MIN64 && n <= MAX64 ? { t: 'i', n } : { t: 'e', e: '#NUM!' };
      this.assign(key(col, row), { kind: 'lit', lit });
      return true;
    }
    const up = content.toUpperCase();
    if (up === 'TRUE' || up === 'FALSE') {
      this.assign(key(col, row), { kind: 'lit', lit: { t: 'b', b: up === 'TRUE' } });
      return true;
    }
    if (content.charCodeAt(0) === 34) {
      // " ... " with no quote in between
      if (
        content.length >= 2 &&
        content.charCodeAt(content.length - 1) === 34 &&
        content.slice(1, content.length - 1).indexOf('"') < 0
      ) {
        this.assign(key(col, row), {
          kind: 'lit',
          lit: { t: 's', s: content.slice(1, content.length - 1) },
        });
        return true;
      }
      return false;
    }
    if (content.charCodeAt(0) === 61) {
      const ast = parseFormula(content.slice(1));
      const cell: Cell =
        ast === null
          ? { kind: 'formula', ast: null, depKeys: [] }
          : { kind: 'formula', ast, depKeys: collectDepKeys(ast) };
      this.assign(key(col, row), cell);
      return true;
    }
    return false;
  }

  applyClear(col: number, row: number): void {
    this.assign(key(col, row), { kind: 'empty' });
  }

  applyCopy(sc: number, sr: number, dc: number, dr: number): void {
    const src = this.cells.get(key(sc, sr));
    let cell: Cell;
    if (src === undefined || src.kind === 'empty') cell = { kind: 'empty' };
    else if (src.kind === 'lit') cell = { kind: 'lit', lit: src.lit! };
    else if (src.ast === null || src.ast === undefined) cell = { kind: 'formula', ast: null, depKeys: [] };
    else {
      const ast = shiftAst(src.ast, dc - sc, dr - sr);
      cell = { kind: 'formula', ast, depKeys: collectDepKeys(ast) };
    }
    this.assign(key(dc, dr), cell);
  }

  private assign(k: number, cell: Cell): void {
    const old = this.cells.get(k);
    if (old !== undefined && old.kind === 'formula' && old.depKeys !== undefined) {
      for (const d of old.depKeys) this.removeEdge(d, k);
    }
    if (cell.kind === 'formula' && cell.depKeys !== undefined) {
      for (const d of cell.depKeys) this.addEdge(d, k);
    }
    this.cells.set(k, cell);
    this.markDirty(k);
  }

  private addEdge(dep: number, dependent: number): void {
    let s = this.rev.get(dep);
    if (s === undefined) {
      s = new Set();
      this.rev.set(dep, s);
    }
    s.add(dependent);
  }

  private removeEdge(dep: number, dependent: number): void {
    const s = this.rev.get(dep);
    if (s !== undefined) {
      s.delete(dependent);
      if (s.size === 0) this.rev.delete(dep);
    }
  }

  // Mark the changed cell and all transitive dependents dirty (BFS, iterative).
  private markDirty(k: number): void {
    if (this.dirty.has(k)) return;
    const q: number[] = [k];
    this.dirty.add(k);
    let qi = 0;
    while (qi < q.length) {
      const cur = q[qi++];
      const deps = this.rev.get(cur);
      if (deps === undefined) continue;
      for (const d of deps) {
        if (!this.dirty.has(d)) {
          this.dirty.add(d);
          q.push(d);
        }
      }
    }
  }

  // ---- recalculation ---------------------------------------------------------
  // Resolve every dirty cell reachable from the requested keys. Iterative
  // Tarjan SCC over the subgraph of dirty cells: SCCs are emitted in
  // dependency order, so evaluation is a straight walk with no recursion.
  private flush(requested: number[]): void {
    if (this.dirty.size === 0) return;
    const idx = new Map<number, number>();
    const low = new Map<number, number>();
    const onStk = new Set<number>();
    const stk: number[] = [];
    let ctr = 0;
    for (const root of requested) {
      if (!this.dirty.has(root) || idx.has(root)) continue;
      idx.set(root, ctr);
      low.set(root, ctr);
      ctr++;
      stk.push(root);
      onStk.add(root);
      const frames: Array<{ cell: number; deps: number[]; i: number }> = [
        { cell: root, deps: this.depListOf(root), i: 0 },
      ];
      while (frames.length > 0) {
        const f = frames[frames.length - 1];
        if (f.i < f.deps.length) {
          const w = f.deps[f.i++];
          if (!this.dirty.has(w)) continue; // already clean: has a valid value
          if (!idx.has(w)) {
            idx.set(w, ctr);
            low.set(w, ctr);
            ctr++;
            stk.push(w);
            onStk.add(w);
            frames.push({ cell: w, deps: this.depListOf(w), i: 0 });
          } else if (onStk.has(w)) {
            const iw = idx.get(w)!;
            if (low.get(f.cell)! > iw) low.set(f.cell, iw);
          }
        } else {
          frames.pop();
          const v = f.cell;
          if (frames.length > 0) {
            const pcell = frames[frames.length - 1].cell;
            const lv = low.get(v)!;
            if (low.get(pcell)! > lv) low.set(pcell, lv);
          }
          if (low.get(v)! === idx.get(v)!) {
            const scc: number[] = [];
            for (;;) {
              const u = stk.pop()!;
              onStk.delete(u);
              scc.push(u);
              if (u === v) break;
            }
            this.resolveScc(scc);
          }
        }
      }
    }
  }

  private depListOf(k: number): number[] {
    const c = this.cells.get(k);
    return c !== undefined && c.depKeys !== undefined ? c.depKeys : [];
  }

  // A non-trivial SCC (or a single cell that references itself) is a cycle:
  // every member is #CYCLE!. A single clean SCC just evaluates its formula.
  private resolveScc(scc: number[]): void {
    if (scc.length > 1 || this.depListOf(scc[0]).indexOf(scc[0]) >= 0) {
      for (const k of scc) {
        this.cells.get(k)!.val = CYCLE_VAL;
        this.dirty.delete(k);
      }
    } else {
      const k = scc[0];
      const c = this.cells.get(k)!;
      c.val = this.resolveCell(c);
      this.dirty.delete(k);
    }
  }

  private resolveCell(c: Cell): Value {
    if (c.kind === 'empty') return EMPTY_VAL;
    if (c.kind === 'lit') return c.lit!;
    if (c.ast === null || c.ast === undefined) return SYNTAX_VAL;
    return evalNode(c.ast, (col, row) => this.readClean(key(col, row)));
  }

  private readClean(k: number): Value {
    const c = this.cells.get(k);
    if (c === undefined) return EMPTY_VAL;
    if (c.kind === 'formula') return c.val !== undefined ? c.val : CYCLE_VAL;
    if (c.kind === 'lit') return c.lit!;
    return EMPTY_VAL;
  }

  // ---- queries ----------------------------------------------------------------
  getValue(col: number, row: number): string {
    const k = key(col, row);
    this.flush([k]);
    return fmtValue(this.readClean(k));
  }

  getRange(cA: number, rA: number, cB: number, rB: number): string {
    const c1 = Math.min(cA, cB);
    const c2 = Math.max(cA, cB);
    const r1 = Math.min(rA, rB);
    const r2 = Math.max(rA, rB);
    const keys: number[] = [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) keys.push(key(c, r));
    this.flush(keys);
    const parts: string[] = [];
    for (const k of keys) parts.push(fmtValue(this.readClean(k)));
    return parts.join(',');
  }

  // Direct references of the current formula: expanded cell by cell, deduped,
  // sorted by column then row, printed without '$'. Off-board references are
  // printed as written (normalized to uppercase). '-' when there are none.
  depsOf(col: number, row: number): string {
    const c = this.cells.get(key(col, row));
    if (c === undefined || c.kind !== 'formula' || c.ast === null || c.ast === undefined) return '-';
    const seen = new Set<string>();
    const list: Array<{ col: number; row: number }> = [];
    const add = (cc: number, rr: number): void => {
      const id = cc + ',' + rr;
      if (!seen.has(id)) {
        seen.add(id);
        list.push({ col: cc, row: rr });
      }
    };
    walkNodes(c.ast, n => {
      if (n.k === 'ref') add(n.ref.col, n.ref.row);
      else if (n.k === 'range' && n.a.ok && n.b.ok) {
        const c1 = Math.min(n.a.col, n.b.col);
        const c2 = Math.max(n.a.col, n.b.col);
        const r1 = Math.min(n.a.row, n.b.row);
        const r2 = Math.max(n.a.row, n.b.row);
        for (let r = r1; r <= r2; r++) for (let cc = c1; cc <= c2; cc++) add(cc, r);
      }
    });
    if (list.length === 0) return '-';
    list.sort((a, b) => a.col - b.col || a.row - b.row);
    const parts: string[] = [];
    for (const x of list) parts.push(colLetters(x.col) + x.row);
    return parts.join(' ');
  }

  evalFormula(body: string): string {
    const ast = parseFormula(body);
    if (ast === null) return '#SYNTAX!';
    this.flush(collectDepKeys(ast));
    const v = evalNode(ast, (c, r) => this.readClean(key(c, r)));
    return fmtValue(v);
  }
}
