/*
 * SPDX-FileCopyrightText: 2026 KTEC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * EditBase's table calculation: formulas in the cells of a table, as LibreOffice
 * Calc and Excel write them (=SUM(B2:B5), =B2*C2, =IF(A1>0;"yes";"no")).
 *
 * This file knows nothing of the page. A table is handed to it as a grid of the
 * text written in each cell; it answers with what each cell shows. The editor
 * keeps the grid and the page in step (editbase.js), and a later spreadsheet app
 * can use the same part with a grid of its own. It is bundled under its own name
 * (EditBaseCalc), so two apps carrying a copy each do not share one.
 *
 * Answers are checked against both LibreOffice Calc and Excel: ; and , both
 * separate the arguments of a function, a circular reference is Err:522, text
 * in arithmetic is #VALUE!, an empty cell counts as 0 in arithmetic and is not
 * counted by COUNT or AVERAGE.
 */
(function (root) {
  'use strict';

  const ERR = {
    DIV0: '#DIV/0!', VALUE: '#VALUE!', REF: '#REF!', NAME: '#NAME?', NA: '#N/A', NUM: '#NUM!',
    CIRC: 'Err:522', PARSE: 'Err:509', MISSING: 'Err:511',
  };
  class CalcError { constructor(code) { this.code = code; } toString() { return this.code; } }
  const fail = (code) => { throw new CalcError(code); };
  const isErr = (v) => v instanceof CalcError;

  /** A1 → { r: 0, c: 0 }. Column letters as in a spreadsheet: A … Z, AA … */
  function parseRef(text) {
    const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,6})$/.exec(text);
    if (!m) { return null; }
    let c = 0;
    for (const ch of m[1].toUpperCase()) { c = c * 26 + (ch.charCodeAt(0) - 64); }
    return { r: Number(m[2]) - 1, c: c - 1 };
  }
  function colName(c) {
    let s = '';
    let n = c + 1;
    while (n > 0) { const k = (n - 1) % 26; s = String.fromCharCode(65 + k) + s; n = Math.floor((n - 1) / 26); }
    return s;
  }

  // ---- reading a formula -------------------------------------------------

  function tokenize(src) {
    const out = [];
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '"') {
        let j = i + 1;
        let s = '';
        for (;;) {
          if (j >= src.length) { fail(ERR.PARSE); }
          if (src[j] === '"') { if (src[j + 1] === '"') { s += '"'; j += 2; continue; } break; }
          s += src[j]; j++;
        }
        out.push({ t: 'str', v: s });
        i = j + 1;
        continue;
      }
      const num = /^(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(src.slice(i));
      if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
      const word = /^\$?[A-Za-z_][A-Za-z0-9_.]*\$?\d*(?::\$?[A-Za-z]{1,3}\$?\d{1,6})?/.exec(src.slice(i));
      if (word) { out.push({ t: 'word', v: word[0], at: i }); i += word[0].length; continue; }
      // a reference to a cell that has been deleted
      if (src.startsWith('#REF!', i)) { out.push({ t: 'gone' }); i += 5; continue; }
      const two = src.slice(i, i + 2);
      if (two === '<>' || two === '<=' || two === '>=') { out.push({ t: 'op', v: two }); i += 2; continue; }
      if ('+-*/^&=<>%(),;'.indexOf(ch) >= 0) { out.push({ t: 'op', v: ch }); i++; continue; }
      fail(ERR.PARSE);
    }
    return out;
  }

  /** Recursive descent, with Calc's order: comparison < & < + - < * / < ^ < unary - < %. */
  function parse(src) {
    const toks = tokenize(src);
    let k = 0;
    const peek = () => toks[k];
    const take = (v) => { if (toks[k] && toks[k].t === 'op' && toks[k].v === v) { k++; return true; } return false; };
    const cmp = () => {
      let a = concat();
      for (;;) {
        const t = peek();
        if (t && t.t === 'op' && ['=', '<>', '<', '>', '<=', '>='].indexOf(t.v) >= 0) { k++; a = { k: 'bin', op: t.v, a, b: concat() }; } else { return a; }
      }
    };
    const concat = () => { let a = add(); while (take('&')) { a = { k: 'bin', op: '&', a, b: add() }; } return a; };
    const add = () => {
      let a = mul();
      for (;;) {
        if (take('+')) { a = { k: 'bin', op: '+', a, b: mul() }; } else if (take('-')) { a = { k: 'bin', op: '-', a, b: mul() }; } else { return a; }
      }
    };
    const mul = () => {
      let a = pow();
      for (;;) {
        if (take('*')) { a = { k: 'bin', op: '*', a, b: pow() }; } else if (take('/')) { a = { k: 'bin', op: '/', a, b: pow() }; } else { return a; }
      }
    };
    const pow = () => { let a = unary(); while (take('^')) { a = { k: 'bin', op: '^', a, b: unary() }; } return a; };
    const unary = () => {
      if (take('-')) { return { k: 'neg', a: unary() }; }
      if (take('+')) { return unary(); }
      return percent();
    };
    const percent = () => { let a = atom(); while (take('%')) { a = { k: 'pct', a }; } return a; };
    const atom = () => {
      const t = toks[k++];
      if (!t) { fail(ERR.PARSE); }
      if (t.t === 'num') { return { k: 'num', v: t.v }; }
      if (t.t === 'str') { return { k: 'str', v: t.v }; }
      if (t.t === 'gone') { return { k: 'gone' }; }
      if (t.t === 'op' && t.v === '(') { const e = cmp(); if (!take(')')) { fail(ERR.PARSE); } return e; }
      if (t.t === 'word') {
        const w = t.v;
        if (take('(')) {
          const args = [];
          if (!take(')')) {
            for (;;) {
              args.push(peekSep() ? { k: 'empty' } : cmp());
              if (take(')')) { break; }
              if (!(take(';') || take(','))) { fail(ERR.PARSE); }
            }
          }
          return { k: 'fn', name: w.toUpperCase(), args };
        }
        const up = w.toUpperCase();
        if (up === 'TRUE') { return { k: 'bool', v: true }; }
        if (up === 'FALSE') { return { k: 'bool', v: false }; }
        const parts = w.split(':');
        if (parts.length === 2) {
          const a = parseRef(parts[0]); const b = parseRef(parts[1]);
          if (!a || !b) { return { k: 'name', v: w }; }
          return { k: 'range', r0: Math.min(a.r, b.r), c0: Math.min(a.c, b.c), r1: Math.max(a.r, b.r), c1: Math.max(a.c, b.c) };
        }
        const ref = parseRef(w);
        return ref ? { k: 'ref', r: ref.r, c: ref.c } : { k: 'name', v: w };
      }
      fail(ERR.PARSE);
      return null;
    };
    const peekSep = () => { const t = peek(); return t && t.t === 'op' && (t.v === ';' || t.v === ',' || t.v === ')'); };
    const tree = cmp();
    if (k !== toks.length) { fail(ERR.PARSE); }
    return tree;
  }

  // ---- rows and columns put in or taken out -------------------------------

  /**
   * The formula as it reads after a row (axis 'r') or a column ('c') went in
   * before index `at` (delta 1), or the one at `at` was taken out (delta -1),
   * as Calc and Excel rewrite it: a reference moves with its cell, a range with
   * a row put inside it grows, one with a row taken out of it shrinks, and what
   * pointed only at the deleted cells says #REF!.
   */
  function adjust(formula, axis, at, delta) {
    const src = String(formula || '');
    if (src.charAt(0) !== '=') { return src; }
    let toks;
    try { toks = tokenize(src.slice(1)); } catch (e) { if (isErr(e)) { return src; } throw e; }
    const move = (part, n) => {
      const m = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,6})$/.exec(part);
      const ref = parseRef(part);
      const r = axis === 'r' ? ref.r + n : ref.r;
      const c = axis === 'c' ? ref.c + n : ref.c;
      return m[1] + colName(c) + m[3] + (r + 1);
    };
    let out = ''; let done = 0;
    toks.forEach((t, k) => {
      const next = toks[k + 1];
      if (t.t !== 'word' || (next && next.t === 'op' && next.v === '(')) { return; }
      const parts = t.v.split(':');
      const refs = parts.map(parseRef);
      if (parts.length > 2 || refs.some((x) => !x)) { return; }
      const pos = refs.map((x) => x[axis]);
      let text = null;
      if (parts.length === 1) {
        if (delta > 0) { if (pos[0] >= at) { text = move(parts[0], 1); } } else if (pos[0] === at) { text = '#REF!'; } else if (pos[0] > at) { text = move(parts[0], -1); }
      } else {
        // which end of the range is the near one on this axis (=SUM(A3:A1) reads too)
        const lo = pos[0] <= pos[1] ? 0 : 1; const hi = 1 - lo;
        const n = [0, 0];
        if (delta > 0) {
          if (pos[lo] >= at) { n[lo] = 1; }
          if (pos[hi] >= at) { n[hi] = 1; }
        } else if (pos[lo] === at && pos[hi] === at) { text = '#REF!'; } else {
          if (pos[lo] > at) { n[lo] = -1; }
          if (pos[hi] >= at) { n[hi] = -1; }
        }
        if (text === null && (n[0] || n[1])) { text = move(parts[0], n[0]) + ':' + move(parts[1], n[1]); }
      }
      if (text === null) { return; }
      out += src.slice(1).slice(done, t.at) + text;
      done = t.at + t.v.length;
    });
    return '=' + out + src.slice(1).slice(done);
  }

  // ---- values ------------------------------------------------------------

  /**
   * What a plain cell holds: a number when its text reads as one, as Calc and
   * Excel read it when it is typed -- 1,234, 12%, ¥1,000, (100), 1 1/2, a date
   * or a time of day -- otherwise its text. Empty is ''.
   */
  function literal(text) {
    const s = String(text == null ? '' : text).replace(/\u00a0/g, ' ').trim();
    if (s === '') { return ''; }
    const t = s.replace(/[０-９．－＋，％（）：／]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    const n = numberLiteral(t);
    if (n != null) { return n; }
    const up = s.toUpperCase();
    if (up === 'TRUE') { return true; }
    if (up === 'FALSE') { return false; }
    const day = dateLiteral(t);
    if (day != null) { return day; }
    const time = /^(\d{1,4}):([0-5]?\d)(?::([0-5]?\d))?$/.exec(t);
    if (time) { return (Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3] || 0)) / 86400; }
    const mixed = /^([-+]?)(\d+) (\d+)\/([1-9]\d*)$/.exec(t);
    if (mixed) { return (mixed[1] === '-' ? -1 : 1) * (Number(mixed[2]) + Number(mixed[3]) / Number(mixed[4])); }
    return s;
  }
  /** "-1,234.5", "12%", "¥1,000", "(100)" as the number they stand for, or null. */
  function numberLiteral(t) {
    let body = t; let sign = 1;
    const bracket = /^\((.*)\)$/.exec(body);
    if (bracket) { body = bracket[1].trim(); sign = -1; }
    const money = /^([-+]?)\s*[¥$\\]\s*(.*)$/.exec(body);
    if (money) { body = money[1] + money[2]; }
    const m = /^([-+]?)((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)([eE][-+]?\d+)?(%?)$/.exec(body);
    if (!m || (bracket && m[1]) || (money && m[4])) { return null; }
    let n = Number((m[1] || '') + m[2].replace(/,/g, '') + (m[3] || ''));
    if (m[4]) { n /= 100; }
    return isFinite(n) ? sign * n : null;
  }
  const toNum = (v) => {
    if (isErr(v)) { throw v; }
    if (typeof v === 'number') { return v; }
    if (typeof v === 'boolean') { return v ? 1 : 0; }
    if (v === '' || v == null) { return 0; }
    const n = literal(v);
    if (typeof n === 'number') { return n; }
    return fail(ERR.VALUE);
  };
  const toText = (v) => {
    if (isErr(v)) { throw v; }
    if (typeof v === 'number') { return numberText(v); }
    if (typeof v === 'boolean') { return v ? 'TRUE' : 'FALSE'; }
    return v == null ? '' : String(v);
  };
  const toBool = (v) => {
    if (isErr(v)) { throw v; }
    if (typeof v === 'boolean') { return v; }
    if (typeof v === 'number') { return v !== 0; }
    if (v === '' || v == null) { return false; }
    const up = String(v).toUpperCase();
    if (up === 'TRUE') { return true; }
    if (up === 'FALSE') { return false; }
    return fail(ERR.VALUE);
  };

  // ---- precision ----------------------------------------------------------
  // Calc and Excel work to fifteen significant digits: 0.57*100 is 57 to them
  // although the binary number is a hair under it. Rounding, cutting off and
  // comparing go by those fifteen digits.
  const sig15 = (x) => Number(x.toPrecision(15));
  const whole = (x) => Number.isInteger(x);
  const same = (a, b) => a === b || (!(whole(a) && whole(b)) && Math.abs(a - b) < Math.abs(a) * Math.pow(2, -48));
  /** a+b, where what is left of two numbers cancelling out is 0 (0.1+0.2-0.3). */
  const plus = (a, b) => { const v = a + b; return !(whole(a) && whole(b)) && same(a, -b) ? 0 : v; };
  /** n to d decimal places, in decimal: how = Math.round (half away from zero), Math.ceil (away) or Math.floor. */
  function cut(n, d, how) {
    if (n === 0 || !isFinite(n)) { return n; }
    const [m, e] = Math.abs(n).toExponential(14).split('e');
    const shifted = Number(m + 'e' + (Number(e) + d));
    if (shifted >= 1e15) { return n; }                 // no digits that far down
    const kept = how(shifted);
    return kept === 0 ? 0 : Math.sign(n) * Number(kept.toExponential().replace(/e(.*)$/, (all, x) => 'e' + (Number(x) - d)));
  }

  /** A number as text, for & and LEN: fifteen significant digits, as Calc and Excel. */
  function numberText(v) {
    if (!isFinite(v)) { return ERR.NUM; }
    const x = sig15(v);
    if (x === 0) { return '0'; }
    const a = Math.abs(x);
    if (a >= 1e15 || a < 1e-9) { return format(x); }
    const s = String(x);
    return /e/.test(s) ? x.toFixed(20).replace(/\.?0+$/, '') : s;
  }

  /**
   * The "General" format: ten significant digits for a long fraction, but never
   * fewer digits than the number is made of -- 123456789012 and 999999999.99
   * show as they are.
   */
  function format(v) {
    if (isErr(v)) { return v.code; }
    if (typeof v === 'boolean') { return v ? 'TRUE' : 'FALSE'; }
    if (typeof v !== 'number') { return v == null ? '' : String(v); }
    if (!isFinite(v)) { return ERR.NUM; }
    const x = sig15(v);
    if (x === 0) { return '0'; }
    const a = Math.abs(x);
    if (a >= 1e15 || a < 1e-9) {
      return x.toExponential(5).replace(/\.?0+e/, 'E').replace(/E\+?/, 'E+').replace('E+-', 'E-');
    }
    const decimals = (String(x).split('.')[1] || '').length;
    const digits = a >= 1 ? Math.floor(Math.log10(a)) + 1 : 0;
    const shown = decimals <= 4 && !/e/.test(String(x)) ? x : Number(x.toPrecision(Math.min(15, Math.max(10, digits + 4))));
    let s = String(shown);
    if (/e/.test(s)) { s = shown.toFixed(10).replace(/\.?0+$/, ''); }
    return s;
  }

  // ---- functions ---------------------------------------------------------

  /** Every value an argument gives, ranges opened out (cells kept as they are). */
  function flat(args, ctx, blanks) {
    const out = [];
    args.forEach((a) => {
      if (a.k === 'range') {
        for (let r = a.r0; r <= a.r1; r++) { for (let c = a.c0; c <= a.c1; c++) { out.push({ v: ctx.cell(r, c), ref: true }); } }
      } else if (a.k === 'ref') {
        out.push({ v: ctx.cell(a.r, a.c), ref: true });
      } else if (a.k !== 'empty') {
        out.push({ v: ev(a, ctx), ref: false });
      } else if (blanks) {
        out.push({ v: 0, ref: false });              // =AVERAGE(1;;3): the one left out is a 0
      }
    });
    return out;
  }
  /** The numbers among them: from cells, only real numbers; typed in, anything that reads as one. */
  function numbers(args, ctx) {
    const out = [];
    flat(args, ctx, true).forEach(({ v, ref }) => {
      if (isErr(v)) { throw v; }
      if (ref) { if (typeof v === 'number') { out.push(v); } return; }
      out.push(toNum(v));
    });
    return out;
  }
  /** A criterion as COUNTIF writes it: ">5", "<>x", "apple", 3. */
  function criterion(c) {
    if (typeof c === 'number') { return (v) => typeof v === 'number' && same(v, c); }
    const m = /^(<>|>=|<=|=|>|<)?(.*)$/.exec(String(c));
    const op = m[1] || '=';
    const rhs = literal(m[2]);
    return (v) => {
      if (typeof rhs === 'number') {
        if (typeof v !== 'number') { return op === '<>'; }
        const eq = same(v, rhs);
        return { '=': eq, '<>': !eq, '>': v > rhs && !eq, '<': v < rhs && !eq, '>=': v > rhs || eq, '<=': v < rhs || eq }[op];
      }
      // * is any run of characters, ? any one, ~* and ~? the marks themselves
      if ((op === '=' || op === '<>') && /[*?~]/.test(String(rhs))) {
        const re = new RegExp('^' + String(rhs).replace(/~([*?~])|([*?])|([.*+?^${}()|[\]\\])/g, (all, lit, wild, other) => (lit ? '\\' + lit : wild ? (wild === '*' ? '[\\s\\S]*' : '[\\s\\S]') : '\\' + other)) + '$', 'iu');
        const hit = typeof v !== 'number' && v != null && v !== '' && re.test(String(v));
        return op === '=' ? hit : !hit;
      }
      const a = String(v == null ? '' : v).toLowerCase(); const b = String(rhs).toLowerCase();
      return { '=': a === b, '<>': a !== b, '>': a > b, '<': a < b, '>=': a >= b, '<=': a <= b }[op];
    };
  }
  const cellsOf = (a, ctx) => {
    if (a.k === 'range') { const out = []; for (let r = a.r0; r <= a.r1; r++) { for (let c = a.c0; c <= a.c1; c++) { out.push([r, c]); } } return out; }
    if (a.k === 'ref') { return [[a.r, a.c]]; }
    return fail(a.k === 'gone' ? ERR.REF : ERR.VALUE);
  };

  const FN = {
    SUM: (a, x) => numbers(a, x).reduce(plus, 0),
    // Excel skips an empty argument of PRODUCT (Calc counts it as 0).
    PRODUCT: (a, x) => { const n = numbers(a.filter((v) => v.k !== 'empty'), x); return n.length ? n.reduce((s, v) => s * v, 1) : 0; },
    AVERAGE: (a, x) => { const n = numbers(a, x); return n.length ? n.reduce(plus, 0) / n.length : fail(ERR.DIV0); },
    MIN: (a, x) => { const n = numbers(a, x); return n.length ? Math.min(...n) : 0; },
    MAX: (a, x) => { const n = numbers(a, x); return n.length ? Math.max(...n) : 0; },
    MEDIAN: (a, x) => {
      const n = numbers(a, x).sort((p, q) => p - q);
      if (!n.length) { return fail(ERR.NUM); }
      const h = Math.floor(n.length / 2);
      return n.length % 2 ? n[h] : (n[h - 1] + n[h]) / 2;
    },
    COUNT: (a, x) => flat(a, x, true).filter(({ v, ref }) => (ref ? typeof v === 'number' : typeof v === 'number' || typeof v === 'boolean' || typeof literal(toText(v)) === 'number')).length,
    COUNTA: (a, x) => flat(a, x, true).filter(({ v }) => !(v === '' || v == null)).length,
    COUNTBLANK: (a, x) => flat(a, x).filter(({ v }) => v === '' || v == null).length,
    COUNTIF: (a, x) => { const ok = criterion(ev(a[1], x)); return cellsOf(a[0], x).filter(([r, c]) => ok(x.cell(r, c))).length; },
    SUMIF: (a, x) => {
      const ok = criterion(ev(a[1], x));
      const test = cellsOf(a[0], x);
      // the range to add takes the shape of the range tested, from its first cell
      const from = a[2] ? cellsOf(a[2], x)[0] : test[0];
      let s = 0;
      test.forEach(([r, c]) => { if (ok(x.cell(r, c))) { const v = x.cell(from[0] + r - test[0][0], from[1] + c - test[0][1]); if (typeof v === 'number') { s = plus(s, v); } } });
      return s;
    },
    ABS: (a, x) => Math.abs(num1(a, x)),
    INT: (a, x) => Math.floor(sig15(num1(a, x))),
    ROUND: (a, x) => cut(num1(a, x), places(a, x), Math.round),
    ROUNDUP: (a, x) => cut(num1(a, x), places(a, x), Math.ceil),
    ROUNDDOWN: (a, x) => cut(num1(a, x), places(a, x), Math.floor),
    TRUNC: (a, x) => FN.ROUNDDOWN(a, x),
    MOD: (a, x) => { const n = num1(a, x); const d = toNum(ev(a[1], x)); if (d === 0) { return fail(ERR.DIV0); } return n - d * Math.floor(n / d); },
    POWER: (a, x) => pw(num1(a, x), toNum(ev(a[1], x))),
    SQRT: (a, x) => { const n = num1(a, x); return n < 0 ? fail(ERR.NUM) : Math.sqrt(n); },
    PI: () => Math.PI,
    IF: (a, x) => (toBool(ev(a[0], x)) ? (a[1] ? ev(a[1], x) : true) : (a[2] ? ev(a[2], x) : false)),
    IFERROR: (a, x) => { if (a.length < 2) { return fail(ERR.MISSING); } try { const v = ev(a[0], x); if (isErr(v)) { throw v; } return v; } catch (e) { if (isErr(e)) { return ev(a[1], x); } throw e; } },
    AND: (a, x) => flat(a, x).every(({ v }) => (v === '' ? true : toBool(v))),
    OR: (a, x) => flat(a, x).some(({ v }) => (v === '' ? false : toBool(v))),
    NOT: (a, x) => !toBool(ev(a[0], x)),
    // CONCATENATE takes one value an argument (a range is #VALUE!); CONCAT takes ranges
    CONCATENATE: (a, x) => a.map((one) => toText(ev(one, x))).join(''),
    CONCAT: (a, x) => flat(a, x).map(({ v }) => toText(v)).join(''),
    LEN: (a, x) => Array.from(toText(ev(a[0], x))).length,
    LEFT: (a, x) => { const s = Array.from(toText(ev(a[0], x))); return s.slice(0, count(a[1], x)).join(''); },
    RIGHT: (a, x) => { const s = Array.from(toText(ev(a[0], x))); const n = count(a[1], x); return n > 0 ? s.slice(-n).join('') : ''; },
    MID: (a, x) => {
      const s = Array.from(toText(ev(a[0], x)));
      const from = Math.trunc(toNum(ev(a[1], x))); const n = count(a[2], x);
      return from < 1 ? fail(ERR.VALUE) : s.slice(from - 1, from - 1 + n).join('');
    },
    UPPER: (a, x) => toText(ev(a[0], x)).toUpperCase(),
    LOWER: (a, x) => toText(ev(a[0], x)).toLowerCase(),
    TRIM: (a, x) => toText(ev(a[0], x)).replace(/\s+/g, ' ').trim(),
    NA: () => fail(ERR.NA),
  };
  const num1 = (a, x) => { if (!a[0]) { return fail(ERR.VALUE); } return toNum(ev(a[0], x)); };
  const places = (a, x) => (a[1] ? Math.trunc(toNum(ev(a[1], x))) : 0);
  /** How many characters: a count below nothing is an error, none given is one. */
  const count = (arg, x) => { const n = arg ? Math.trunc(toNum(ev(arg, x))) : 1; return n < 0 ? fail(ERR.VALUE) : n; };
  const pw = (a, b) => {
    // an odd root of a number below zero is real: (-8)^(1/3) is -2
    if (a < 0 && !whole(b) && whole(sig15(1 / b)) && Math.abs(sig15(1 / b)) % 2 === 1) { return -Math.pow(-a, b); }
    const v = Math.pow(a, b); return isFinite(v) && !isNaN(v) ? v : fail(ERR.NUM);
  };

  // ---- evaluation --------------------------------------------------------

  function ev(n, ctx) {
    switch (n.k) {
      case 'num': return n.v;
      case 'str': return n.v;
      case 'bool': return n.v;
      case 'empty': return '';
      case 'gone': return fail(ERR.REF);
      case 'ref': { const v = ctx.cell(n.r, n.c); if (isErr(v)) { throw v; } return v; }
      case 'range': {
        // A range where one value is wanted: Calc takes the cell in the same row
        // or column as the formula (implicit intersection).
        if (n.c0 === n.c1 && ctx.at.r >= n.r0 && ctx.at.r <= n.r1) { return ev({ k: 'ref', r: ctx.at.r, c: n.c0 }, ctx); }
        if (n.r0 === n.r1 && ctx.at.c >= n.c0 && ctx.at.c <= n.c1) { return ev({ k: 'ref', r: n.r0, c: ctx.at.c }, ctx); }
        return fail(ERR.VALUE);
      }
      case 'name': return fail(ERR.NAME);
      case 'neg': return -toNum(ev(n.a, ctx));
      case 'pct': return toNum(ev(n.a, ctx)) / 100;
      case 'fn': {
        const f = FN[n.name];
        if (!f) { return fail(ERR.NAME); }
        return f(n.args, ctx);
      }
      case 'bin': {
        const a = ev(n.a, ctx);
        const b = ev(n.b, ctx);
        switch (n.op) {
          case '+': return plus(toNum(a), toNum(b));
          case '-': return plus(toNum(a), -toNum(b));
          case '*': return toNum(a) * toNum(b);
          case '/': { const d = toNum(b); return d === 0 ? fail(ERR.DIV0) : toNum(a) / d; }
          case '^': return pw(toNum(a), toNum(b));
          case '&': return toText(a) + toText(b);
          default: {
            let c;
            const na = typeof a === 'number' || a === '';
            const nb = typeof b === 'number' || b === '';
            if (na && nb) { const p = a === '' ? 0 : a; const q = b === '' ? 0 : b; c = same(p, q) ? 0 : p < q ? -1 : 1; }
            else if (typeof a === 'number' || typeof b === 'number') { c = typeof a === 'number' ? -1 : 1; } // numbers sort before text
            else { const p = toText(a).toLowerCase(); const q = toText(b).toLowerCase(); c = p < q ? -1 : p > q ? 1 : 0; }
            return { '=': c === 0, '<>': c !== 0, '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 }[n.op];
          }
        }
      }
      default: return fail(ERR.PARSE);
    }
  }

  /** Whether the formula's answer is an empty cell itself (not a text that is empty): shown as 0. */
  function blankCell(tree, ctx) {
    const empty = (r, c) => { const src = ctx.grid[r] && ctx.grid[r][c]; return src == null || String(src).trim() === ''; };
    switch (tree.k) {
      case 'ref': return empty(tree.r, tree.c);
      case 'range': return tree.c0 === tree.c1 ? empty(ctx.at.r, tree.c0) : empty(tree.r0, ctx.at.c);
      case 'fn': {
        if (tree.name === 'IF') { const arm = tree.args[toBool(ev(tree.args[0], ctx)) ? 1 : 2]; return !!arm && blankCell(arm, ctx); }
        if (tree.name === 'IFERROR') { try { ev(tree.args[0], ctx); } catch (e) { return blankCell(tree.args[1], ctx); } return blankCell(tree.args[0], ctx); }
        return false;
      }
      default: return false;
    }
  }

  /**
   * Work out a whole table. grid[r][c] is the text written in each cell -- a
   * formula when it starts with "=". The answer has the same shape: for each
   * cell, { value, text, error, formula } where text is what the cell shows.
   * Cells are worked out on demand and remembered; a cell met again while it is
   * still being worked out is a circle (Err:522), as Calc says.
   */
  function compute(grid, formats) {
    const rows = grid.length;
    const memo = new Map();
    const busy = new Set();
    const trees = new Map();
    const key = (r, c) => r + ',' + c;
    const valueAt = (r, c) => {
      if (r < 0 || c < 0 || r >= rows || !grid[r] || c >= grid[r].length) { return new CalcError(ERR.REF); }
      const k = key(r, c);
      if (memo.has(k)) { return memo.get(k); }
      const src = grid[r][c] == null ? '' : String(grid[r][c]);
      if (src.charAt(0) !== '=' || src.length < 2) { const v = literal(src); memo.set(k, v); return v; }
      if (busy.has(k)) { return new CalcError(ERR.CIRC); }
      busy.add(k);
      let v;
      try {
        let tree = trees.get(src);
        if (!tree) { tree = parse(src.slice(1)); trees.set(src, tree); }
        const ctx = { cell: valueAt, at: { r, c }, grid };
        v = ev(tree, ctx);
        if (v === '' && blankCell(tree, ctx)) { v = 0; }
        if (typeof v === 'number' && !isFinite(v)) { v = new CalcError(ERR.NUM); }
      } catch (e) {
        if (isErr(e)) { v = e; } else { throw e; }
      }
      busy.delete(k);
      // A cell inside a circle is itself in error, whatever it made of the circle.
      memo.set(k, v);
      return v;
    };
    return grid.map((row, r) => (row || []).map((src, c) => {
      const v = valueAt(r, c);
      const formula = String(src == null ? '' : src).charAt(0) === '=' && String(src).length > 1;
      const code = formats && formats[r] ? formats[r][c] || '' : '';
      return { value: isErr(v) ? null : v, text: formatAs(v, code), error: isErr(v) ? v.code : '', formula };
    }));
  }

  // ---- number formats (BUGS #291) ---------------------------------------
  // A cell's number format, written as Calc writes a format code: 0, 0.00,
  // #,##0, 0%, ¥#,##0, 0.00E+00, YYYY/MM/DD, @ (text). A date is a day count
  // from 1899-12-30, as in Calc and Excel.
  const DAY0 = Date.UTC(1899, 11, 30);
  function dateParts(n) {
    const d = new Date(DAY0 + Math.floor(n) * 86400000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
  }
  function formatDate(n, code) {
    const p = dateParts(n);
    const two = (x) => String(x).padStart(2, '0');
    return code.replace(/YYYY|YY|MM|M|DD|D|"([^"]*)"/g, (t, lit) => {
      if (lit != null) { return lit; }
      return { YYYY: String(p.y), YY: two(p.y % 100), MM: two(p.m), M: String(p.m), DD: two(p.d), D: String(p.d) }[t];
    });
  }
  function formatNumberCode(n, code) {
    let c = code;
    // A % in quotes is only a character; a bare one means times 100.
    const pct = /%/.test(c.replace(/"[^"]*"/g, ''));
    if (pct) { n *= 100; c = c.replace(/%(?=(?:[^"]*"[^"]*")*[^"]*$)/, ''); }
    const m = /^([^#0]*)([#0][#0,]*)(?:\.(0+))?(E\+0+)?(.*)$/.exec(c);
    if (!m) { return format(n); }
    const pre = m[1].replace(/"/g, ''); const int = m[2]; const dec = m[3] ? m[3].length : 0; const exp = m[4]; const post = m[5].replace(/"/g, '');
    const neg = n < 0;
    let body;
    if (exp) {
      let e = n === 0 ? 0 : Math.floor(Math.log10(Math.abs(n)));
      let mant = cut(Math.abs(n) / Math.pow(10, e), dec, Math.round);
      if (mant >= 10) { mant /= 10; e += 1; }
      body = mant.toFixed(dec) + 'E' + (e < 0 ? '-' : '+') + String(Math.abs(e)).padStart(exp.length - 2, '0');
    } else {
      body = cut(Math.abs(n), dec, Math.round).toFixed(dec);
      if (/,/.test(int)) { const parts = body.split('.'); parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ','); body = parts.join('.'); }
      if (!/0/.test(int) && /^0(\.|$)/.test(body)) { body = body.replace(/^0/, ''); }
    }
    const zero = Number(body.replace(/[^\d]/g, '')) === 0;
    return (neg && !zero ? '-' : '') + pre + body + (pct ? '%' : '') + post;
  }
  /** What a value shows in a cell with a format code ('' is Calc's "General"). */
  function formatAs(v, code) {
    if (isErr(v)) { return v.code; }
    if (!code || code === 'General') { return format(v); }
    if (code === '@') { return toText(v); }
    if (typeof v !== 'number') { return format(v); }
    if (/[YMD]/.test(code.replace(/"[^"]*"/g, ''))) { return formatDate(v, code); }
    return formatNumberCode(v, code);
  }
  /**
   * A date typed as 2026/9/29, 2026-09-29, 2026年9月29日, or 9/29 and 9月29日 (this
   * year), as its day count; null when it is no date (2026/2/30).
   */
  function dateLiteral(s) {
    const text = String(s).trim();
    let m = /^(\d{4})([/.-])(\d{1,2})\2(\d{1,2})$/.exec(text);
    let y; let mo; let d;
    if (m) { y = Number(m[1]); mo = Number(m[3]); d = Number(m[4]); } else if ((m = /^(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日$/.exec(text))) { y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]); } else if ((m = /^(\d{1,2})\/(\d{1,2})$/.exec(text)) || (m = /^(\d{1,2})月\s*(\d{1,2})日$/.exec(text))) { y = new Date().getFullYear(); mo = Number(m[1]); d = Number(m[2]); } else { return null; }
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) { return null; }
    return Math.round((t - DAY0) / 86400000);
  }

  /**
   * The functions, as the formula bar lists them: the group, how the call is
   * written (Calc's ; between arguments), and what it does. The words are English
   * and translated by the app that shows them.
   */
  const FUNCS = [
    ['SUM', 'Mathematical', 'SUM(number 1; number 2; …)', 'Adds the numbers.'],
    ['PRODUCT', 'Mathematical', 'PRODUCT(number 1; number 2; …)', 'Multiplies the numbers.'],
    ['ROUND', 'Mathematical', 'ROUND(number; places)', 'Rounds to the given number of decimal places.'],
    ['ROUNDUP', 'Mathematical', 'ROUNDUP(number; places)', 'Rounds away from zero.'],
    ['ROUNDDOWN', 'Mathematical', 'ROUNDDOWN(number; places)', 'Rounds towards zero.'],
    ['INT', 'Mathematical', 'INT(number)', 'Rounds down to a whole number.'],
    ['ABS', 'Mathematical', 'ABS(number)', 'The number without its sign.'],
    ['MOD', 'Mathematical', 'MOD(number; divisor)', 'The remainder after dividing.'],
    ['POWER', 'Mathematical', 'POWER(number; power)', 'A number raised to a power.'],
    ['SQRT', 'Mathematical', 'SQRT(number)', 'The square root.'],
    ['PI', 'Mathematical', 'PI()', 'The number π.'],
    ['SUMIF', 'Mathematical', 'SUMIF(range; criterion; sum range)', 'Adds the cells that meet a criterion.'],
    ['AVERAGE', 'Statistical', 'AVERAGE(number 1; number 2; …)', 'The average of the numbers.'],
    ['MIN', 'Statistical', 'MIN(number 1; number 2; …)', 'The smallest number.'],
    ['MAX', 'Statistical', 'MAX(number 1; number 2; …)', 'The largest number.'],
    ['MEDIAN', 'Statistical', 'MEDIAN(number 1; number 2; …)', 'The middle number.'],
    ['COUNT', 'Statistical', 'COUNT(value 1; value 2; …)', 'Counts the numbers.'],
    ['COUNTA', 'Statistical', 'COUNTA(value 1; value 2; …)', 'Counts the cells that are not empty.'],
    ['COUNTBLANK', 'Statistical', 'COUNTBLANK(range)', 'Counts the empty cells.'],
    ['COUNTIF', 'Statistical', 'COUNTIF(range; criterion)', 'Counts the cells that meet a criterion.'],
    ['IF', 'Logical', 'IF(test; then; otherwise)', 'One value if the test is true, another if it is not.'],
    ['IFERROR', 'Logical', 'IFERROR(value; if error)', 'The value, or something else when it is an error.'],
    ['AND', 'Logical', 'AND(test 1; test 2; …)', 'TRUE when every test is true.'],
    ['OR', 'Logical', 'OR(test 1; test 2; …)', 'TRUE when any test is true.'],
    ['NOT', 'Logical', 'NOT(test)', 'The opposite of the test.'],
    ['CONCATENATE', 'Text', 'CONCATENATE(text 1; text 2; …)', 'Joins the texts together.'],
    ['LEN', 'Text', 'LEN(text)', 'The number of characters.'],
    ['LEFT', 'Text', 'LEFT(text; count)', 'The first characters.'],
    ['RIGHT', 'Text', 'RIGHT(text; count)', 'The last characters.'],
    ['MID', 'Text', 'MID(text; start; count)', 'Characters from the middle.'],
    ['UPPER', 'Text', 'UPPER(text)', 'In capital letters.'],
    ['LOWER', 'Text', 'LOWER(text)', 'In small letters.'],
    ['TRIM', 'Text', 'TRIM(text)', 'Without extra spaces.'],
  ].map(([name, group, syntax, about]) => ({ name, group, syntax, about }));

  const api = { compute, adjust, format, formatAs, literal, parseRef, colName, ERR, FUNCS };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
  if (root) { root.EditBaseCalc = api; }
}(typeof window !== 'undefined' ? window : null));
