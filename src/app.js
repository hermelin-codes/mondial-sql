let db = null;
let ALL_TABLE_NAMES = [];
let TABLE_COLUMNS = {};
let expandedTables = new Set();
let erZoom = 1, erPanX = 0, erPanY = 0;

function parseSchema(schemaText) {
  const tables = [];
  const tableRegex = /CREATE TABLE\s+(\w+)\s*\(([\s\S]*?)\);/gi;
  let match;
  while ((match = tableRegex.exec(schemaText)) !== null) {
    const name = match[1];
    const body = match[2];
    const cols = [];
    let depth = 0, cur = '';
    for (const ch of body) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { cols.push(cur); cur = ''; }
      else cur += ch;
    }
    if (cur.trim()) cols.push(cur);
    const colNames = [];
    for (const c of cols) {
      const t = c.trim();
      if (/^PRIMARY KEY/i.test(t) || /^UNIQUE/i.test(t) || /^CONSTRAINT/i.test(t)) continue;
      const m2 = t.match(/^(\w+)\s+([\w()]+)/);
      if (m2) colNames.push(m2[1] + ' ' + m2[2]);
    }
    tables.push({ name, columns: colNames });
  }
  return tables;
}

function renderTableList(tables) {
  const container = document.getElementById('table-list');
  tables.sort((a, b) => a.name.localeCompare(b.name));
  for (const t of tables) {
    const details = document.createElement('details');
    details.className = 'table-entry';
    const summary = document.createElement('summary');
    const nameSpan = document.createElement('span');
    nameSpan.textContent = t.name;
    nameSpan.className = 'tname';
    summary.appendChild(nameSpan);
    const insertBtn = document.createElement('button');
    insertBtn.className = 'insert-btn';
    insertBtn.textContent = 'SELECT';
    insertBtn.title = T.insertTitle(t.name);
    insertBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      document.getElementById('sql-input').value = 'SELECT * FROM ' + t.name + ' LIMIT 20;';
      syncEditor();
      document.querySelector('.tables-toggle').removeAttribute('open');
    };
    summary.appendChild(insertBtn);
    details.appendChild(summary);
    const colsDiv = document.createElement('div');
    colsDiv.className = 'cols';
    colsDiv.textContent = t.columns.join(', ');
    details.appendChild(colsDiv);
    container.appendChild(details);
  }
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function renderResults(results) {
  const container = document.getElementById('results');
  container.innerHTML = '';
  if (!results || results.length === 0) {
    const p = document.createElement('div');
    p.className = 'status-line';
    p.style.display = 'block';
    p.textContent = T.noRows;
    container.appendChild(p);
    return;
  }
  results.forEach((res, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'result-set';
    const h3 = document.createElement('h3');
    const maxRows = 500;
    const shown = Math.min(res.values.length, maxRows);
    h3.textContent = results.length > 1
      ? T.resultN(idx + 1, res.values.length)
      : T.rows(res.values.length);
    wrap.appendChild(h3);
    const scrollDiv = document.createElement('div');
    scrollDiv.className = 'table-scroll';
    const table = document.createElement('table');
    table.className = 'result-table';
    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    res.columns.forEach(col => {
      const th = document.createElement('th');
      th.textContent = col;
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (let i = 0; i < shown; i++) {
      const tr = document.createElement('tr');
      res.values[i].forEach(val => {
        const td = document.createElement('td');
        td.textContent = val === null ? 'NULL' : String(val);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scrollDiv.appendChild(table);
    wrap.appendChild(scrollDiv);
    if (res.values.length > maxRows) {
      const note = document.createElement('div');
      note.className = 'truncate-note';
      note.textContent = T.hiddenRows(res.values.length - maxRows);
      wrap.appendChild(note);
    }
    container.appendChild(wrap);
  });
}

// ---------- Ausfuehrlichere Fehlermeldungen ----------
// 1. Vermutete Fehlerstelle (Zeile, Spalte, Ausschnitt mit ^^^), 2. Erklaerung mit Tipp,
// darunter "Meintest du …?" und die Originalmeldung von SQLite.

let errorMark = null; // { value, s, e }: Stelle im Editor, die unterstrichen wird, solange sich nichts aendert

const SQL_TOKEN_RE = /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`[^`]*`?|\[[^\]]*\]?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|\|\||<=|>=|<>|!=|==|\S/g;

function sqlTokens(sql) {
  const toks = [];
  const re = new RegExp(SQL_TOKEN_RE.source, 'g');
  let m;
  while ((m = re.exec(sql)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    if (/^(--|\/\*)/.test(m[0])) continue;
    toks.push({ s: m.index, e: m.index + m[0].length, t: m[0], u: m[0].toUpperCase() });
    if (toks.length > 5000) break;
  }
  return toks;
}

const isWordTok = (t) => !!t && /^[A-Za-z_]\w*$/.test(t.t);
const isKeywordTok = (t) => isWordTok(t) && SQL_HL_KEYWORDS.has(t.t.toLowerCase());
const isNameTok = (t) => !!t && ((isWordTok(t) && !isKeywordTok(t)) || /^["`[]/.test(t.t));

// Nur uebersetzen, nichts ausfuehren: prueft, ob SQLite den Text bis hierhin schon als falsch erkennt
function syntaxErrorIn(text) {
  try {
    for (const st of db.iterateStatements(text)) st.free();
    return null;
  } catch (e) {
    return String(e.message || e);
  }
}

// Kleinstes Stueck der Abfrage, das schon einen Syntaxfehler hat -> sein letztes Wort ist die Fehlerstelle
function locateSyntaxError(sql, toks) {
  if (!db || toks.length > 1500) return -1;
  for (let i = 0; i < toks.length; i++) {
    const r = syntaxErrorIn(sql.slice(0, toks[i].e));
    if (r && /syntax error|unrecognized token/i.test(r)) return i;
  }
  return -1;
}

const findTok = (toks, pred, from) => {
  for (let i = from || 0; i < toks.length; i++) if (pred(toks[i], i)) return i;
  return -1;
};

// Liefert { i: Tokenindex } oder { end: true } oder null
function locateError(query, message, toks, hint) {
  let m;
  if (/incomplete input/i.test(message)) return { end: true };
  if (/syntax error|unrecognized token/i.test(message)) {
    let i = locateSyntaxError(query, toks);
    // Falsch geschriebenes Schluesselwort (FORM statt FROM): SQLite stolpert erst ein Wort spaeter
    if (hint && hint.dataset.kind === 'keyword' && hint.dataset.wrong) {
      const w = hint.dataset.wrong;
      const j = findTok(toks, t => t.t === w);
      if (j !== -1 && (i === -1 || j <= i)) i = j;
    }
    // Syntax aus anderen Dialekten: das fremde Wort selbst markieren
    const foreign = findTok(toks, (t, k) => t.u === 'MINUS'
      || (t.u === 'FETCH' && toks[k + 1] && ['FIRST', 'NEXT'].includes(toks[k + 1].u))
      || (t.u === 'TOP' && toks[k - 1] && toks[k - 1].u === 'SELECT'));
    if (foreign !== -1 && (i === -1 || foreign <= i)) i = foreign;
    if (i === -1 && (m = message.match(/near "(.+)": syntax error/i))) {
      const word = m[1];
      i = findTok(toks, t => t.t === word);
    }
    return i === -1 ? null : { i };
  }
  if ((m = message.match(/no such column: (.+)$/i))) {
    const parts = m[1].trim().split('.');
    if (parts.length === 2) {
      const i = findTok(toks, (t, k) => t.t.toLowerCase() === parts[0].toLowerCase()
        && toks[k + 1] && toks[k + 1].t === '.' && toks[k + 2] && toks[k + 2].t.toLowerCase() === parts[1].toLowerCase());
      return i === -1 ? null : { i, len: 3 };
    }
    const i = findTok(toks, (t, k) => t.t.toLowerCase() === parts[0].toLowerCase() && !(toks[k - 1] && toks[k - 1].t === '.'));
    return i === -1 ? null : { i };
  }
  if ((m = message.match(/ambiguous column name: (.+)$/i))) {
    const col = m[1].trim().toLowerCase();
    const i = findTok(toks, (t, k) => t.t.toLowerCase() === col && !(toks[k - 1] && toks[k - 1].t === '.'));
    return i === -1 ? null : { i };
  }
  if ((m = message.match(/no such table: (?:main\.)?(.+)$/i))) {
    const name = m[1].trim().toLowerCase();
    const i = findTok(toks, t => t.t.toLowerCase() === name);
    return i === -1 ? null : { i };
  }
  if ((m = message.match(/no such function: (.+)$/i)) || (m = message.match(/misuse of (?:aggregate|window) function (\w+)\(\)/i))) {
    const name = m[1].trim().toLowerCase();
    const where = findTok(toks, t => t.u === 'WHERE');
    let i = findTok(toks, (t, k) => t.t.toLowerCase() === name && toks[k + 1] && toks[k + 1].t === '(', where === -1 ? 0 : where);
    if (i === -1) i = findTok(toks, (t, k) => t.t.toLowerCase() === name && toks[k + 1] && toks[k + 1].t === '(');
    return i === -1 ? null : { i };
  }
  return null;
}

// Erklaerung in normaler Sprache: [Ueberschrift, Text] oder null
function explainError(query, message, toks, loc, hint) {
  const X = T.errx;
  const i = loc && loc.i !== undefined ? loc.i : -1;
  const t = i >= 0 ? toks[i] : null;
  const p = i > 0 ? toks[i - 1] : null;
  const pp = i > 1 ? toks[i - 2] : null;
  const hasSeq = (a, b) => findTok(toks, (tk, k) => tk.u === a && toks[k + 1] && (!b || b.includes(toks[k + 1].u))) !== -1;
  let m;

  if (/incomplete input/i.test(message)) {
    let depth = 0;
    toks.forEach(tk => { if (tk.t === '(') depth++; else if (tk.t === ')') depth--; });
    const last = toks[toks.length - 1];
    if (last && /^'/.test(last.t) && !/^'(?:[^']|'')*'$/.test(last.t)) return X.unclosedString;
    if (depth > 0) return X.missingParen(depth);
    return last ? X.endsEarly(last.t) : null;
  }
  if ((m = message.match(/unrecognized token: "(.*)"$/i))) {
    if (/^['"]/.test(m[1])) return X.unclosedString;
    return X.badChar(m[1].slice(0, 3));
  }
  if (/syntax error/i.test(message)) {
    if (hint && hint.dataset.kind === 'keyword') return X.keywordTypo(hint.dataset.wrong, hint.dataset.right);
    if (findTok(toks, tk => tk.u === 'MINUS') !== -1) return X.oracleMinus;
    if (hasSeq('FETCH', ['FIRST', 'NEXT'])) return X.oracleFetch;
    if (hasSeq('SELECT', ['TOP'])) return X.top;
    if (!t) return null;
    const CLAUSES = ['FROM', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'UNION', 'EXCEPT', 'INTERSECT', 'ON', ')'];
    if (p && p.t === ',' && CLAUSES.includes(t.u)) return X.trailingComma(t.u === ')' ? ')' : t.u);
    if (p && (p.u === 'GROUP' || p.u === 'ORDER') && t.u !== 'BY') return X.missingBy(p.u);
    if (t.u === 'WHERE') {
      // gab es in derselben Klammerebene schon ein WHERE nach dem letzten SELECT?
      let depth = 0, seen = false;
      for (let k = i - 1; k >= 0; k--) {
        const tk = toks[k];
        if (tk.t === ')') depth++;
        else if (tk.t === '(') { if (depth === 0) break; depth--; }
        else if (depth === 0 && tk.u === 'SELECT') break;
        else if (depth === 0 && tk.u === 'WHERE') { seen = true; break; }
      }
      if (seen) return X.doubleWhere;
    }
    if (t.t === ')') {
      let depth = 0;
      for (let k = 0; k <= i; k++) { if (toks[k].t === '(') depth++; else if (toks[k].t === ')') depth--; }
      if (depth < 0) return X.extraParen;
    }
    if (isNameTok(t) && isNameTok(p) && pp && (isNameTok(pp) || /^[\d')]/.test(pp.t))) return X.missingComma(p.t, t.t);
    return X.syntaxGeneric(t.t);
  }
  if ((m = message.match(/ambiguous column name: (.+)$/i))) {
    const col = m[1].trim();
    const tables = tablesInQuery(query).filter(tb => (TABLE_COLUMNS[tb] || []).some(c => columnName(c).toLowerCase() === col.toLowerCase()));
    const aliasMap = buildAliasMap(query, ALL_TABLE_NAMES);
    let ex = (tables[0] || 'Tabelle') + '.' + col;
    if (tables[0]) {
      const aliasTok = toks.find(tk => isWordTok(tk) && aliasMap[tk.t.toLowerCase()] === tables[0] && tk.t.toLowerCase() !== tables[0].toLowerCase());
      if (aliasTok) ex = aliasTok.t + '.' + col;
    }
    return X.ambiguous(col, tables.join(', ') || '…', ex);
  }
  if ((m = message.match(/misuse of (?:aggregate|window) function (\w+)\(\)/i))) return X.aggInWhere(m[1].toUpperCase());
  if ((m = message.match(/sub-select returns (\d+) columns/i))) return X.subCols(m[1]);
  if ((m = message.match(/(ORDER|GROUP) BY term out of range - should be between 1 and (\d+)/i))) return X.termRange(m[1].toUpperCase(), m[2]);
  if (/HAVING clause on a non-aggregate query|GROUP BY clause is required before HAVING/i.test(message)) return X.havingNoGroup;
  if ((m = message.match(/SELECTs to the left and right of (.+?) do not have the same number/i))) return X.setOpCols(m[1].toUpperCase());
  if ((m = message.match(/no such column: (.+)$/i))) {
    const raw = m[1].trim();
    if (raw.toLowerCase() === 'rownum') return X.rownum;
    const parts = raw.split('.');
    if (parts.length === 2) {
      const table = buildAliasMap(query, ALL_TABLE_NAMES)[parts[0].toLowerCase()];
      if (!table) return X.unknownAlias(parts[0]);
      return X.colNotInTable(parts[1], table);
    }
    const COMPARE = ['=', '==', '<>', '!=', '<', '>', '<=', '>=', 'LIKE'];
    const inList = p && (p.t === '(' || p.t === ',') && findTok(toks, (tk, k) => tk.u === 'IN' && toks[k + 1] && toks[k + 1].t === '(' && k < i) !== -1;
    if (p && (COMPARE.includes(p.u) || inList) && !(hint && hint.dataset.wrong)) return X.probablyString(raw);
    return X.colMissing(raw);
  }
  if ((m = message.match(/no such table: (?:main\.)?(.+)$/i))) {
    const name = m[1].trim();
    return name.toLowerCase() === 'dual' ? X.dual : X.tableMissing(name);
  }
  if ((m = message.match(/no such function: (.+)$/i))) return X.funcMissing(m[1].trim());
  return null;
}

// Ausschnitt mit ^^^ unter der Fehlerstelle (pos/len beziehen sich auf den Editortext)
function errorSnippet(full, pos, len) {
  const lineStart = full.lastIndexOf('\n', pos - 1) + 1;
  let lineEnd = full.indexOf('\n', pos);
  if (lineEnd === -1) lineEnd = full.length;
  let line = full.slice(lineStart, lineEnd).replace(/\t/g, ' ');
  let col = pos - lineStart;
  let width = Math.max(1, Math.min(len, lineEnd - pos) || 1);
  // lange Zeilen um die Fehlerstelle herum kuerzen
  const MAX = 90;
  if (line.length > MAX) {
    const from = Math.max(0, Math.min(col - 40, line.length - MAX));
    const cut = line.slice(from, from + MAX);
    line = (from > 0 ? '…' : '') + cut + (from + MAX < line.length ? '…' : '');
    col = col - from + (from > 0 ? 1 : 0);
    width = Math.min(width, MAX - (col - (from > 0 ? 1 : 0)));
  }
  const lineNo = full.slice(0, lineStart).split('\n').length;
  const prevStart = lineStart > 0 ? full.lastIndexOf('\n', lineStart - 2) + 1 : -1;
  const prev = prevStart >= 0 ? full.slice(prevStart, lineStart - 1).replace(/\t/g, ' ') : null;
  return { lineNo, col: pos - lineStart + 1, line, prev: prev && prev.length <= MAX && line[0] !== '…' ? prev : null,
           caret: ' '.repeat(Math.max(0, col)) + '^'.repeat(Math.max(1, width)) };
}

function makeErrTag() {
  const tag = document.createElement('span');
  tag.className = 'err-tag';
  tag.textContent = T.errx.tag;
  return tag;
}

function showError(query, message, lead) {
  const errorArea = document.getElementById('error-area');
  errorArea.innerHTML = '';
  errorMark = null;
  const ta = document.getElementById('sql-input');
  const full = ta.value;
  const offset = typeof lead === 'number' && full.slice(lead, lead + query.length) === query ? lead : full.indexOf(query);

  let hint = null, toks = [], loc = null, why = null;
  try { hint = buildSuggestion(query, message); } catch (e) { hint = null; }
  try {
    toks = sqlTokens(query);
    loc = locateError(query, message, toks, hint);
    why = explainError(query, message, toks, loc, hint);
  } catch (e) { loc = null; why = null; } // Erklaerung ist Zusatz, darf die Anzeige nie verhindern

  // 1. Vermutete Fehlerstelle
  if (loc && offset >= 0) {
    let pos, len = 0, word = '';
    if (loc.end) {
      const trimmed = query.replace(/\s+$/, '');
      pos = offset + trimmed.length;
    } else {
      const a = toks[loc.i], b = toks[Math.min(toks.length - 1, loc.i + (loc.len || 1) - 1)];
      pos = offset + a.s;
      len = b.e - a.s;
      word = query.slice(a.s, b.e);
    }
    const snip = errorSnippet(full, pos, len);
    const head = document.createElement('div');
    head.className = 'err-loc';
    // Ohne Erklaerung ist die Fehlerstelle selbst die Vermutung
    if (!why) head.appendChild(makeErrTag());
    head.appendChild(document.createTextNode(loc.end ? T.errx.atEnd(snip.lineNo) : T.errx.where(snip.lineNo, snip.col, word)));
    errorArea.appendChild(head);
    const pre = document.createElement('pre');
    pre.className = 'err-snippet';
    if (snip.prev !== null && snip.prev.trim()) {
      const dim = document.createElement('span');
      dim.className = 'err-prev';
      dim.textContent = snip.prev + '\n';
      pre.appendChild(dim);
    }
    pre.appendChild(document.createTextNode(snip.line + '\n'));
    const caret = document.createElement('span');
    caret.className = 'err-caret';
    caret.textContent = snip.caret;
    pre.appendChild(caret);
    errorArea.appendChild(pre);
    if (len > 0) errorMark = { value: full, s: pos, e: pos + len };
  }

  // 2. Erklaerung
  if (why) {
    const box = document.createElement('div');
    box.className = 'err-explain';
    box.appendChild(makeErrTag());
    const strong = document.createElement('strong');
    strong.textContent = why[0];
    box.appendChild(strong);
    box.appendChild(document.createTextNode(' ' + why[1]));
    errorArea.appendChild(box);
  }

  // Spaltenliste weglassen, wenn die Erklaerung schon sagt, worum es geht
  if (hint && !hint.dataset.wrong && why && why[2]) hint = null;
  if (hint) errorArea.appendChild(hint);

  // Originalmeldung: gross, wenn es sonst nichts gibt, sonst klein darunter
  const msg = document.createElement('div');
  if (loc || why) {
    msg.className = 'err-raw';
    msg.textContent = T.errx.raw + message;
  } else {
    msg.className = 'error-msg';
    msg.textContent = message;
  }
  errorArea.appendChild(msg);
  syncEditor();
}

// ---------- "Meintest du …?" nach einem Fehler (nur beim Ausführen, nie beim Tippen) ----------
const SQLITE_FUNCS = ['abs', 'avg', 'cast', 'char', 'coalesce', 'count', 'date', 'datetime', 'group_concat',
  'hex', 'ifnull', 'iif', 'instr', 'julianday', 'length', 'like', 'lower', 'ltrim', 'max', 'min', 'nullif',
  'printf', 'random', 'replace', 'round', 'rtrim', 'sign', 'strftime', 'substr', 'substring', 'sum', 'time',
  'total', 'trim', 'typeof', 'upper', 'row_number', 'rank', 'dense_rank', 'lag', 'lead'];
// Funktionen aus anderen Dialekten (v. a. Oracle) und ihre SQLite-Entsprechung
const FUNC_EQUIVALENTS = { nvl: 'IFNULL', len: 'LENGTH' };
const SQL_SUGGEST_KEYWORDS = ['SELECT', 'FROM', 'WHERE', 'GROUP', 'ORDER', 'BY', 'HAVING', 'LIMIT', 'DISTINCT',
  'JOIN', 'INNER', 'LEFT', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING', 'AS', 'AND', 'OR', 'NOT', 'IN', 'EXISTS',
  'BETWEEN', 'LIKE', 'IS', 'NULL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC', 'UNION', 'INTERSECT',
  'EXCEPT', 'WITH', 'ALL', 'OFFSET'];

function editDistance(a, b) {
  a = a.toLowerCase(); b = b.toLowerCase();
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      // vertauschte Nachbarbuchstaben zaehlen nur als ein Fehler
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

// Kandidaten nach Aehnlichkeit; bevorzugte Kandidaten gewinnen bei Gleichstand
function closestNames(word, candidates, preferred) {
  const limit = Math.max(1, Math.floor(word.length / 3));
  const seen = new Set();
  const scored = [];
  for (const c of candidates) {
    const key = c.toLowerCase();
    if (seen.has(key) || key === word.toLowerCase()) continue;
    seen.add(key);
    const dist = editDistance(word, c);
    if (dist <= limit) scored.push({ c, dist, pref: preferred && preferred.has(key) ? 0 : 1 });
  }
  scored.sort((x, y) => x.dist - y.dist || x.pref - y.pref || x.c.localeCompare(y.c));
  return scored.slice(0, 3).map(s => s.c);
}

function columnName(def) {
  const i = def.indexOf(' ');
  return i === -1 ? def : def.slice(0, i);
}

function buildSuggestion(query, message) {
  let m, wrong, options = [], kind = '';

  if ((m = message.match(/no such column: (.+)$/i))) {
    wrong = m[1].trim();
    const dot = wrong.lastIndexOf('.');
    const col = dot === -1 ? wrong : wrong.slice(dot + 1);
    const prefix = dot === -1 ? '' : wrong.slice(0, dot + 1);
    const usedTables = tablesInQuery(query);
    const preferred = new Set();
    usedTables.forEach(t => (TABLE_COLUMNS[t] || []).forEach(c => preferred.add(columnName(c).toLowerCase())));
    const all = [];
    Object.values(TABLE_COLUMNS).forEach(cols => cols.forEach(c => all.push(columnName(c))));
    options = closestNames(col, all, preferred).map(c => prefix + c);
    kind = T.kindColumn;
    if (!options.length && usedTables.length) {
      const inTables = usedTables.map(t => t + ': ' + (TABLE_COLUMNS[t] || []).map(columnName).join(', '));
      return makeHint(null, null, T.colsOfTables + inTables.join(' · '));
    }
  } else if ((m = message.match(/no such table: (.+)$/i))) {
    wrong = m[1].trim().replace(/^main\./i, '');
    options = closestNames(wrong, ALL_TABLE_NAMES);
    kind = T.kindTable;
  } else if ((m = message.match(/no such function: (.+)$/i))) {
    wrong = m[1].trim();
    const known = FUNC_EQUIVALENTS[wrong.toLowerCase()];
    options = known ? [known] : closestNames(wrong, SQLITE_FUNCS).map(f => f.toUpperCase());
    kind = T.kindFunction;
  } else if (/syntax error/i.test(message)) {
    // SQLite meldet oft das Wort NACH dem Tippfehler ("SELECT Name FORM Country" -> near "Country"),
    // weil es "FORM" fuer einen Alias haelt. Daher alle Woerter der Abfrage gegen Schluesselwoerter pruefen.
    const known = new Set(ALL_TABLE_NAMES.map(t => t.toLowerCase()));
    Object.values(TABLE_COLUMNS).forEach(cols => cols.forEach(c => known.add(columnName(c).toLowerCase())));
    SQLITE_FUNCS.forEach(f => known.add(f));
    const words = query.replace(/'(?:[^']|'')*'?|"(?:[^"]|"")*"?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
                       .match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
    for (const w of words) {
      if (w.length < 4 || known.has(w.toLowerCase()) || SQL_SUGGEST_KEYWORDS.includes(w.toUpperCase())) continue;
      const hit = closestNames(w, SQL_SUGGEST_KEYWORDS);
      if (hit.length && editDistance(w, hit[0]) <= (w.length >= 6 ? 2 : 1)) {
        wrong = w; options = [hit[0]]; kind = T.kindKeyword;
        break;
      }
    }
  }
  if (!options.length) return null;
  const el = makeHint(wrong, options, null, kind);
  el.dataset.wrong = wrong;
  el.dataset.right = options[0];
  el.dataset.kind = kind === T.kindKeyword ? 'keyword' : 'other';
  return el;
}

function makeHint(wrong, options, plainText, kind) {
  const div = document.createElement('div');
  div.className = 'suggest';
  if (plainText) {
    div.innerHTML = '<span class="muted">' + escapeHtml(plainText) + '</span>';
    return div;
  }
  div.appendChild(document.createTextNode(T.didYouMean));
  options.forEach((opt, i) => {
    if (i > 0) div.appendChild(document.createTextNode(i === options.length - 1 ? T.or : ', '));
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = opt;
    b.title = T.replaceTitle(wrong, opt);
    b.onclick = () => replaceInEditor(wrong, opt);
    div.appendChild(b);
  });
  div.appendChild(document.createTextNode('?'));
  const note = document.createElement('span');
  note.className = 'muted';
  note.textContent = T.tapToReplace(kind);
  div.appendChild(note);
  return div;
}

function replaceInEditor(wrong, right) {
  const ta = document.getElementById('sql-input');
  const esc = wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(^|[^A-Za-z0-9_])' + esc + '(?![A-Za-z0-9_])', 'gi');
  ta.value = ta.value.replace(re, (all, pre) => pre + right);
  syncEditor();
  updateViz(ta.value);
  ta.focus();
}

// ---------- Visualisierung: Tabellenbeziehungen & Abfrage-Ablauf ----------

// Spalten-Layout nach dem Mondial-III Referential-Dependencies-Diagramm.
// Reihenfolge = von oben nach unten wie im PDF.
function edgeKey(a, b) { return a + '||' + b; }

// Geometrie-Konstanten
const ER_BOX_W = 132;
const ER_COL_X = [4, 170, 336, 502];   // linke Kante je Spalte
const ER_TOP = 8;
const ER_HEAD_H = 22;
const ER_ROW_H = 12.5;
const ER_GAP = 8;
const ER_VIEWBOX = { w: 640, h: 380 };
const ER_HEIGHT_DEFAULT = 440;
let erHeight = ER_HEIGHT_DEFAULT; // Hoehe des Diagramms in px, per Ziehen aenderbar

// Positionen dynamisch berechnen (abhängig davon, welche Tabellen ausgeklappt sind).
function computeLayout(expandedSet) {
  const pos = {};
  let maxBottom = 0;
  ER_COLUMNS.forEach((col, ci) => {
    let y = ER_TOP;
    const x = ER_COL_X[ci];
    for (const name of col) {
      const cols = TABLE_COLUMNS[name] || [];
      const isOpen = expandedSet.has(name);
      const h = isOpen ? ER_HEAD_H + cols.length * ER_ROW_H + 6 : ER_HEAD_H;
      pos[name] = { x, y, w: ER_BOX_W, h, col: ci, open: isOpen };
      y += h + ER_GAP;
    }
    maxBottom = Math.max(maxBottom, y);
  });
  return { pos, maxBottom };
}

function erTransform() {
  const cx = ER_VIEWBOX.w / 2, cy = ER_VIEWBOX.h / 2;
  return `translate(${cx + erPanX},${cy + erPanY}) scale(${erZoom}) translate(${-cx},${-cy})`;
}

function applyErTransform() {
  const g = document.getElementById('er-viewport');
  if (g) g.setAttribute('transform', erTransform());
}

function extractUsedTablesHeuristic(sql, allNames) {
  // Fallback (z. B. während des Tippens, solange die Query noch nicht lauffähig ist):
  // Nur Tabellen aus der FROM-/JOIN-Klausel gelten als benutzt.
  // Spalten wie c.population oder p.country dürfen NICHT als Tabelle zählen,
  // auch wenn sie zufällig wie ein Tabellenname heißen.
  const text = sql || '';
  const lowerToName = {};
  allNames.forEach(n => { lowerToName[n.toLowerCase()] = n; });

  // Erste FROM-Klausel bis zum nächsten Top-Level-Schlüsselwort isolieren.
  const fromMatch = text.match(/\bFROM\b([\s\S]*?)(?:\bWHERE\b|\bGROUP\s+BY\b|\bHAVING\b|\bORDER\s+BY\b|\bLIMIT\b|\bUNION\b|\bEXCEPT\b|\bINTERSECT\b|;|$)/i);
  if (!fromMatch) return [];
  const fromClause = fromMatch[1];

  const result = [];
  const addName = (raw) => {
    const nm = lowerToName[(raw || '').toLowerCase()];
    if (nm && !result.includes(nm)) result.push(nm);
  };

  // An JOIN-Schlüsselwörtern trennen; ON-/USING-Bedingungen enthalten nur Spalten.
  const segments = fromClause.split(/\b(?:INNER\s+|LEFT\s+|RIGHT\s+|FULL\s+|CROSS\s+|OUTER\s+|NATURAL\s+)*JOIN\b/i);
  for (let seg of segments) {
    seg = seg.replace(/\bON\b[\s\S]*$/i, ' ').replace(/\bUSING\b\s*\([^)]*\)/gi, ' ');
    // Komma-getrennte Tabellenreferenzen: "province p, city c"
    for (const ref of seg.split(',')) {
      const t = ref.trim();
      if (!t || t.startsWith('(')) continue; // Subqueries überspringen
      const m = t.match(/^["'`]?([A-Za-z_][A-Za-z0-9_]*)/);
      if (m) addName(m[1]);
    }
  }
  return result;
}

function buildAliasMap(sql, allNames) {
  // SQLite gibt im Query-Plan bei Aliasen nur den Alias aus (z.B. "SCAN p" statt "SCAN Province").
  // Diese Map löst Alias -> echter Tabellenname auf, damit der Plan trotzdem richtig gelesen wird.
  const KEYWORDS = new Set([
    'where', 'group', 'by', 'order', 'having', 'join', 'inner', 'left', 'right', 'full',
    'outer', 'cross', 'natural', 'on', 'using', 'as', 'select', 'from', 'union', 'except',
    'intersect', 'limit', 'set', 'values', 'and', 'or', 'not', 'desc', 'asc',
  ]);
  const map = {};
  allNames.forEach(n => { map[n.toLowerCase()] = n; });
  for (const name of allNames) {
    const re = new RegExp('\\b' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b(?:\\s+AS)?\\s+([A-Za-z_][A-Za-z0-9_]*)', 'gi');
    let m;
    while ((m = re.exec(sql)) !== null) {
      const alias = m[1];
      if (KEYWORDS.has(alias.toLowerCase())) continue;
      map[alias.toLowerCase()] = name;
    }
  }
  return map;
}

function tablesFromQueryPlan(sql) {
  // Fragt SQLite selbst, welche Tabellen die Query anfasst (EXPLAIN QUERY PLAN).
  // Gibt null zurück, wenn die Query (noch) nicht gültig/lauffähig ist -> Aufrufer nutzt Fallback.
  if (!db || !sql || !sql.trim()) return null;
  let res;
  try {
    res = db.exec('EXPLAIN QUERY PLAN ' + sql);
  } catch (e) {
    return null; // Query unvollständig oder ungültig -> Fallback verwenden
  }
  if (!res || !res.length || !res[0].values) return [];
  const nameByLower = buildAliasMap(sql, ALL_TABLE_NAMES);
  const cols = res[0].columns || [];
  let detailIdx = cols.indexOf('detail');
  const found = [];
  for (const row of res[0].values) {
    const detail = String((detailIdx >= 0 ? row[detailIdx] : row[row.length - 1]) || '');
    // Zeilen wie "SCAN City", "SCAN TABLE City AS c", "SEARCH Country USING INDEX ..."
    const re = /\b(?:SCAN|SEARCH)\s+(?:TABLE\s+)?[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?/gi;
    let m;
    while ((m = re.exec(detail)) !== null) {
      const nm = nameByLower[m[1].toLowerCase()];
      if (nm && !found.includes(nm)) found.push(nm);
    }
  }
  return found;
}

let lastDetectionSource = 'regex'; // 'sql' oder 'regex' – zeigt an, wie usedTables zuletzt ermittelt wurden

function extractUsedTables(sql, allNames) {
  // Primär: echten Query-Plan von SQLite nutzen (exakt, deckt auch Subqueries/CTEs ab).
  const planned = tablesFromQueryPlan(sql);
  if (planned !== null) {
    lastDetectionSource = 'sql';
    return planned;
  }
  // Fallback: Regex-Heuristik, solange die Query noch nicht lauffähig ist.
  lastDetectionSource = 'regex';
  return extractUsedTablesHeuristic(sql, allNames);
}

function getSelectedColumnsInfo(sql, tableColumns) {
  // null = alle Spalten gelten als enthalten (z. B. SELECT * oder keine eindeutige Liste erkannt)
  const text = sql || '';
  const m = text.match(/\bSELECT\b([\s\S]*?)\bFROM\b/i);
  if (!m) return null;
  const selectText = m[1];
  const items = [];
  let depth = 0, cur = '';
  for (const ch of selectText) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { items.push(cur); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) items.push(cur);
  const trimmed = items.map(s => s.trim()).filter(Boolean);
  if (trimmed.length === 0) return null;
  if (trimmed.some(it => it === '*' || /\.\s*\*$/.test(it))) return null;
  const included = new Set();
  for (const colDef of tableColumns) {
    const colName = colDef.split(' ')[0];
    const re = new RegExp('(^|[^A-Za-z0-9_])' + colName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^A-Za-z0-9_]|$)', 'i');
    if (trimmed.some(it => re.test(it))) included.add(colName.toLowerCase());
  }
  return included;
}

// ---------- Join-Spalten aus der Abfrage ----------
// Findet Gleichheitsbedingungen wie "m.Name = g.Mountain" (in ON und WHERE, auch in Unterabfragen)
// und loest Aliase auf echte Tabellen und Spalten auf. Unbekanntes wird ignoriert.
function stripSqlNoise(sql) {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

function findColumn(table, name) {
  const lower = String(name).toLowerCase();
  for (const def of TABLE_COLUMNS[table] || []) {
    const c = def.split(' ')[0];
    if (c.toLowerCase() === lower) return c;
  }
  return null;
}

function extractJoinColumns(sql) {
  if (!sql || !sql.trim() || !ALL_TABLE_NAMES.length) return [];
  let text;
  try { text = stripSqlNoise(sql); } catch (e) { return []; }
  const aliasMap = buildAliasMap(text, ALL_TABLE_NAMES);
  const re = /\b([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\s*=\s*([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)\b/g;
  const out = [];
  const seen = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    const ta = aliasMap[m[1].toLowerCase()];
    const tb = aliasMap[m[3].toLowerCase()];
    if (!ta || !tb) continue;
    const ca = findColumn(ta, m[2]);
    const cb = findColumn(tb, m[4]);
    if (!ca || !cb) continue;
    if (ta === tb && ca === cb) continue; // z. B. g2.Country = g.Country (gleiche Spalte)
    const key = [ta + '.' + ca, tb + '.' + cb].sort().join('=');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ a: { table: ta, col: ca }, b: { table: tb, col: cb } });
  }
  return out;
}

const pairKey = (a, b) => [a, b].sort().join('|');

function renderERDiagram(sql) {
  const ER_COL = erColors();
  const el = document.getElementById('viz-er');
  const usedList = extractUsedTables(sql || '', ALL_TABLE_NAMES);
  const usedSet = new Set(usedList);
  const usedInDiagram = new Set(usedList.filter(n => ER_NODE_NAMES.has(n)));
  const extra = usedList.filter(n => !ER_NODE_NAMES.has(n));

  // Bereinige manuell ausgeklappte Tabellen, die es nicht (mehr) gibt.
  for (const n of Array.from(expandedTables)) if (!ER_NODE_NAMES.has(n)) expandedTables.delete(n);

  // Sichtbare Spalten = manuell ausgeklappt ODER in der Query verwendet.
  const openSet = new Set([...expandedTables, ...usedInDiagram]);
  const hasQuery = !!(sql && sql.trim());

  const { pos, maxBottom } = computeLayout(openSet);
  const viewH = Math.max(ER_VIEWBOX.h, maxBottom + 6);

  // Aktive Kanten: beide Endpunkte in der Query verwendet.
  const activePath = [];
  for (const [a, b, via] of ER_EDGES) {
    if (usedSet.has(a) && usedSet.has(b)) activePath.push([a, b, via]);
  }

  // Join-Bedingungen auf Spaltenebene, nur wenn beide Tabellen sichtbar ausgeklappt sind
  const colJoins = extractJoinColumns(sql).filter(j =>
    pos[j.a.table] && pos[j.b.table] && pos[j.a.table].open && pos[j.b.table].open);
  const joinedPairs = new Set(colJoins.map(j => pairKey(j.a.table, j.b.table)));
  const joinColsByTable = {};
  for (const j of colJoins) {
    for (const s of [j.a, j.b]) {
      if (!joinColsByTable[s.table]) joinColsByTable[s.table] = new Set();
      joinColsByTable[s.table].add(s.col.toLowerCase());
    }
  }
  const condsByPair = {};
  for (const j of colJoins) {
    const k = pairKey(j.a.table, j.b.table);
    if (!condsByPair[k]) condsByPair[k] = [];
    condsByPair[k].push(`${j.a.table}.${j.a.col} = ${j.b.table}.${j.b.col}`);
  }

  // Mitte einer Spaltenzeile in einer ausgeklappten Box
  function rowY(p, table, col) {
    const cols = TABLE_COLUMNS[table] || [];
    const i = cols.findIndex(d => d.split(' ')[0] === col);
    return p.y + ER_HEAD_H + 10 + Math.max(0, i) * ER_ROW_H - 3;
  }

  // Ankerpunkt einer Box zu einer Zielspalte hin.
  function anchor(p, towardCol) {
    const midY = p.y + (p.open ? ER_HEAD_H / 2 : p.h / 2);
    if (towardCol > p.col) return { x: p.x + p.w, y: midY, side: 'r' };
    if (towardCol < p.col) return { x: p.x, y: midY, side: 'l' };
    return { x: p.x + p.w, y: midY, side: 'r' }; // gleiche Spalte -> rechts ausbauchen
  }

  let edgesSvg = '';
  for (const [a, b, via] of ER_EDGES) {
    const pa = pos[a], pb = pos[b];
    if (!pa || !pb) continue;
    // Ist die Verknuepfung schon spaltengenau gezeichnet, bleibt die Tabellenlinie im Hintergrund
    const active = usedSet.has(a) && usedSet.has(b) && !joinedPairs.has(pairKey(a, b));
    const dim = hasQuery && !active;
    const stroke = active ? ER_COL.edgeActive : (dim ? ER_COL.edgeDim : ER_COL.edge);
    const sw = active ? 1.8 : 0.8;

    if (a === b) { // Selbstbezug (River.River)
      const x = pa.x + pa.w, y = pa.y + (pa.open ? ER_HEAD_H / 2 : pa.h / 2);
      edgesSvg += `<path d="M ${x} ${y - 5} C ${x + 26} ${y - 12}, ${x + 26} ${y + 12}, ${x} ${y + 5}" fill="none" stroke="${stroke}" stroke-width="${sw}"><title>${escapeHtml(edgeVia(via, LANG))}</title></path>`;
      continue;
    }
    const A = anchor(pa, pb.col), B = anchor(pb, pa.col);
    let d;
    if (pa.col === pb.col) {
      const bow = 20 + Math.abs(A.y - B.y) * 0.12;
      d = `M ${A.x} ${A.y} C ${A.x + bow} ${A.y}, ${B.x + bow} ${B.y}, ${B.x} ${B.y}`;
    } else {
      const mx = (A.x + B.x) / 2;
      d = `M ${A.x} ${A.y} C ${mx} ${A.y}, ${mx} ${B.y}, ${B.x} ${B.y}`;
    }
    edgesSvg += `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${sw}"><title>${escapeHtml(a)} → ${escapeHtml(b)}: ${escapeHtml(edgeVia(via, LANG))}</title></path>`;
  }

  // Spaltengenaue Join-Linien, z. B. Mountain.Name -> geo_Mountain.Mountain
  // Linien, die durch dieselbe Luecke laufen, bekommen je eine eigene Spur, damit sie nicht
  // uebereinander liegen. Ein Rand in Hintergrundfarbe trennt sie sichtbar, wo sie sich kreuzen.
  const geo = colJoins.map(j => {
    const pa = pos[j.a.table], pb = pos[j.b.table];
    const ya = rowY(pa, j.a.table, j.a.col), yb = rowY(pb, j.b.table, j.b.col);
    let xa, xb;
    if (pa.col < pb.col) { xa = pa.x + pa.w; xb = pb.x; }
    else if (pa.col > pb.col) { xa = pa.x; xb = pb.x + pb.w; }
    else { xa = pa.x + pa.w; xb = pb.x + pb.w; }
    const same = pa.col === pb.col;
    const group = same ? 'same|' + xa : Math.min(xa, xb) + '|' + Math.max(xa, xb);
    return { j, xa, ya, xb, yb, same, group, lane: 0 };
  });
  const groups = {};
  geo.forEach(g => { (groups[g.group] = groups[g.group] || []).push(g); });
  Object.values(groups).forEach(list => {
    list.sort((p, q) => (Math.min(p.ya, p.yb) - Math.min(q.ya, q.yb)) || (p.ya - q.ya));
    // Abstand der Spuren: so breit, wie die Luecke zwischen den Boxen es hergibt
    const width = list[0].same ? 30 : Math.abs(list[0].xb - list[0].xa) - 12;
    const step = list.length > 1 ? Math.max(4, Math.min(14, width / (list.length - 1))) : 0;
    list.forEach((g, i) => { g.lane = (g.same ? i : i - (list.length - 1) / 2) * step; });
  });

  let dotsSvg = '';
  for (const g of geo) {
    const { j, xa, ya, xb, yb } = g;
    let d;
    if (g.same) {
      const bow = 18 + Math.abs(ya - yb) * 0.12 + g.lane;
      d = `M ${xa} ${ya} C ${xa + bow} ${ya}, ${xb + bow} ${yb}, ${xb} ${yb}`;
    } else {
      const mx = (xa + xb) / 2 + g.lane;
      d = `M ${xa} ${ya} C ${mx} ${ya}, ${mx} ${yb}, ${xb} ${yb}`;
    }
    const label = `${j.a.table}.${j.a.col} = ${j.b.table}.${j.b.col}`;
    edgesSvg += `<path d="${d}" fill="none" stroke="${ER_COL.box}" stroke-width="5" />`;
    edgesSvg += `<path d="${d}" fill="none" stroke="${ER_COL.edgeActive}" stroke-width="1.6"><title>${escapeHtml(label)}</title></path>`;
    dotsSvg += `<circle cx="${xa}" cy="${ya}" r="2.4" fill="${ER_COL.edgeActive}" /><circle cx="${xb}" cy="${yb}" r="2.4" fill="${ER_COL.edgeActive}" />`;
  }

  // Knoten
  let nodesSvg = '';
  for (const name of ER_NODE_NAMES) {
    const p = pos[name];
    const active = usedInDiagram.has(name);
    const cols = TABLE_COLUMNS[name] || [];
    const includedSet = active ? getSelectedColumnsInfo(sql, cols) : null;

    const headFill = active ? ER_COL.text : ER_COL.box;
    const headText = active ? ER_COL.box : ER_COL.text;
    const borderCol = active ? ER_COL.text : ER_COL.border;

    let box = `<g data-table="${escapeHtml(name)}" style="cursor:pointer;">`;
    box += `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="4" fill="${ER_COL.box}" stroke="${borderCol}" stroke-width="${active ? 1.4 : 1}" />`;
    box += `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${ER_HEAD_H}" rx="4" fill="${headFill}" stroke="${borderCol}" stroke-width="${active ? 1.4 : 1}" />`;
    if (p.open) box += `<line x1="${p.x}" y1="${p.y + ER_HEAD_H}" x2="${p.x + p.w}" y2="${p.y + ER_HEAD_H}" stroke="${borderCol}" stroke-width="0.8" />`;
    box += `<text x="${p.x + 8}" y="${p.y + 15}" font-size="10" font-weight="600" font-family="ui-monospace, monospace" fill="${headText}">${escapeHtml(name)}</text>`;
    if (!p.open) box += `<text x="${p.x + p.w - 8}" y="${p.y + 15}" text-anchor="end" font-size="9" font-family="ui-monospace, monospace" fill="${active ? ER_COL.box : ER_COL.count}">${cols.length}</text>`;

    if (p.open) {
      cols.forEach((colDef, i) => {
        const spaceIdx = colDef.indexOf(' ');
        const colName = spaceIdx === -1 ? colDef : colDef.slice(0, spaceIdx);
        const ty = p.y + ER_HEAD_H + 10 + i * ER_ROW_H;
        const isJoin = !!(joinColsByTable[name] && joinColsByTable[name].has(colName.toLowerCase()));
        const excluded = !isJoin && includedSet && !includedSet.has(colName.toLowerCase());
        const fill = excluded ? ER_COL.colOff : ER_COL.col;
        const deco = excluded ? ' text-decoration="line-through"' : (isJoin ? ' font-weight="700"' : '');
        box += `<text x="${p.x + 8}" y="${ty}" font-size="9" font-family="ui-monospace, monospace" fill="${fill}"${deco}>${escapeHtml(colName)}</text>`;
      });
    }
    box += `</g>`;
    nodesSvg += box;
  }

  const svg = `<svg id="er-svg" viewBox="0 0 ${ER_VIEWBOX.w} ${viewH}" width="100%" height="${erHeight}" preserveAspectRatio="xMidYMin meet">
    <g id="er-viewport" transform="${erTransform()}">${edgesSvg}${nodesSvg}${dotsSvg}</g>
  </svg>`;

  const statusLabel = lastDetectionSource === 'sql' ? 'SQL-Plan' : 'Regex-Fallback';
  const statusHtml = hasQuery
    ? `<span class="detect-status" title="${T.detectTitle(statusLabel)}"><span class="detect-dot ${lastDetectionSource}"></span>${statusLabel}</span>`
    : '';

  let html = `<div class="viz-heading"><span>${T.erHeading}</span>${statusHtml}</div>
    <div class="er-canvas" id="er-canvas-wrap">${svg}<div class="resize-handle rh-y" id="er-resize" role="separator" aria-orientation="horizontal" tabindex="0" title="${T.resizeTitle}"></div></div>
    <div class="er-controls">
      <button type="button" class="er-zoom-btn" id="er-zoom-out" title="${T.zoomOut}">&minus;</button>
      <button type="button" class="er-zoom-btn" id="er-zoom-in" title="${T.zoomIn}">+</button>
      <button type="button" class="er-zoom-btn" id="er-zoom-reset" title="${T.zoomReset}">Reset</button>
      <span class="er-hint-text">${T.erHint}</span>
    </div>`;

  // Liste unter dem Diagramm: echte Bedingung aus der Abfrage, sonst die aus dem Schema
  const pathRows = [];
  const listed = new Set();
  for (const [a, b, via] of activePath) {
    const k = pairKey(a, b);
    if (condsByPair[k]) {
      if (listed.has(k)) continue;
      listed.add(k);
      pathRows.push([a, b, condsByPair[k].join(' AND ')]);
    } else {
      pathRows.push([a, b, edgeVia(via, LANG)]);
    }
  }
  for (const j of colJoins) { // Joins ohne hinterlegte Beziehung, z. B. Country.Capital = City.Name
    const k = pairKey(j.a.table, j.b.table);
    if (listed.has(k)) continue;
    listed.add(k);
    pathRows.push([j.a.table, j.b.table, condsByPair[k].join(' AND ')]);
  }

  if (pathRows.length) {
    html += `<div class="path-block"><div class="path-title">${T.joinPath}</div>`;
    for (const [a, b, via] of pathRows) {
      html += `<div class="path-row"><span class="path-pair">${escapeHtml(a)} ↔ ${escapeHtml(b)}</span><span class="path-via">${escapeHtml(via)}</span></div>`;
    }
    html += `</div>`;
  } else if (hasQuery && usedInDiagram.size > 1) {
    html += `<div class="viz-extra">${T.noDirectLink}</div>`;
  }

  if (extra.length) {
    const tags = extra.map(n => escapeHtml(n)).join(', ');
    html += `<div class="viz-extra">${T.notInDiagram}${tags}</div>`;
  }
  if (!hasQuery) {
    html += `<div class="viz-hint">${T.erDefault}</div>`;
  }

  el.innerHTML = html;
}

const PIPELINE_STEPS = [
  { label: 'FROM / JOIN', test: /\bFROM\b/i, desc: T.pipe.from },
  { label: 'WHERE', test: /\bWHERE\b/i, desc: T.pipe.where },
  { label: 'GROUP BY', test: /\bGROUP\s+BY\b/i, desc: T.pipe.group },
  { label: 'HAVING', test: /\bHAVING\b/i, desc: T.pipe.having },
  { label: 'SELECT', test: /\bSELECT\b/i, desc: T.pipe.select },
  { label: 'DISTINCT', test: /\bDISTINCT\b/i, desc: T.pipe.distinct },
  { label: 'ORDER BY', test: /\bORDER\s+BY\b/i, desc: T.pipe.order },
  { label: 'LIMIT', test: /\bLIMIT\b/i, desc: T.pipe.limit },
];

function renderPipeline(sql) {
  const el = document.getElementById('viz-pipeline');
  const text = sql || '';
  let html = `<div class="viz-heading">${T.pipeHeading}</div><div class="pipeline">`;
  PIPELINE_STEPS.forEach((step, i) => {
    const active = step.test.test(text);
    html += `<div class="pipe-step ${active ? 'active' : ''}">
      <div class="pipe-num">${i + 1}</div>
      <div class="pipe-body">
        <div class="pipe-label">${step.label}</div>
        <div class="pipe-desc">${step.desc}</div>
      </div>
    </div>`;
    if (i < PIPELINE_STEPS.length - 1) {
      html += `<div class="pipe-arrow ${active ? 'active' : ''}">↓</div>`;
    }
  });
  html += `</div>`;
  if (!text.trim()) {
    html += `<div class="viz-hint">${T.pipeHint}</div>`;
  }
  el.innerHTML = html;
}

function updateViz(sql) {
  renderERDiagram(sql);
  renderPipeline(sql);
}

document.querySelectorAll('.viz-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.viz-tab').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const target = btn.dataset.viz;
    document.getElementById('viz-er').style.display = target === 'er' ? 'block' : 'none';
    document.getElementById('viz-pipeline').style.display = target === 'pipeline' ? 'block' : 'none';
  });
});

(function setupErInteractions() {
  const container = document.getElementById('viz-er');
  let dragging = false, dragMoved = false, dragStart = { x: 0, y: 0 }, startPan = { x: 0, y: 0 };

  container.addEventListener('mousedown', (e) => {
    if (!e.target.closest('svg')) return;
    dragging = true;
    dragMoved = false;
    dragStart = { x: e.clientX, y: e.clientY };
    startPan = { x: erPanX, y: erPanY };
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStart.x, dy = e.clientY - dragStart.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) dragMoved = true;
    const svgEl = document.getElementById('er-svg');
    if (!svgEl) return;
    // Ein Massstab fuer beide Achsen (preserveAspectRatio meet), sonst verrutscht das
    // Verschieben, sobald das Diagramm hoeher oder breiter gezogen wurde
    const ctm = svgEl.getScreenCTM();
    const rect = svgEl.getBoundingClientRect();
    const s = ctm && ctm.a ? ctm.a : rect.width / ER_VIEWBOX.w;
    if (!s || !isFinite(s)) return;
    erPanX = startPan.x + dx / s;
    erPanY = startPan.y + dy / s;
    applyErTransform();
  });

  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    if (!dragMoved) {
      const target = e.target.closest('[data-table]');
      if (target) {
        const name = target.getAttribute('data-table');
        if (expandedTables.has(name)) expandedTables.delete(name);
        else expandedTables.add(name);
        renderERDiagram(document.getElementById('sql-input').value);
      }
    }
  });

  container.addEventListener('wheel', (e) => {
    const svgEl = e.target.closest('svg');
    if (!svgEl) return;
    e.preventDefault();
    // Zoomstaerke haengt von der Scrollmenge ab statt fest 15 % pro Event.
    // Touchpads feuern viele kleine Events, Mausraeder wenige grosse.
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;        // Zeilen -> Pixel
    else if (e.deltaMode === 2) dy *= 400;  // Seiten -> Pixel
    dy = Math.max(-100, Math.min(100, dy));
    // Pinch auf dem Touchpad kommt als Wheel mit ctrlKey und kleinen Werten
    const speed = e.ctrlKey ? 0.008 : 0.0015;
    const newZoom = Math.min(3, Math.max(0.4, erZoom * Math.exp(-dy * speed)));
    if (newZoom === erZoom) return;
    // Punkt unter dem Mauszeiger bleibt stehen
    const ctm = svgEl.getScreenCTM();
    if (ctm) {
      const pt = svgEl.createSVGPoint();
      pt.x = e.clientX; pt.y = e.clientY;
      const m = pt.matrixTransform(ctm.inverse());
      const cx = ER_VIEWBOX.w / 2, cy = ER_VIEWBOX.h / 2;
      const px = (m.x - cx - erPanX) / erZoom + cx;
      const py = (m.y - cy - erPanY) / erZoom + cy;
      erPanX = m.x - cx - (px - cx) * newZoom;
      erPanY = m.y - cy - (py - cy) * newZoom;
    }
    erZoom = newZoom;
    applyErTransform();
  }, { passive: false });

  container.addEventListener('click', (e) => {
    if (e.target.closest('#er-zoom-in')) { erZoom = Math.min(3, erZoom * 1.25); applyErTransform(); return; }
    if (e.target.closest('#er-zoom-out')) { erZoom = Math.max(0.4, erZoom / 1.25); applyErTransform(); return; }
    if (e.target.closest('#er-zoom-reset')) { erZoom = 1; erPanX = 0; erPanY = 0; applyErTransform(); return; }
    // Klicks auf Tabellen-Knoten im SVG werden oben per mouseup behandelt.
  });
})();

function runQuery() {
  const raw = document.getElementById('sql-input').value;
  const sql = raw.trim();
  const lead = raw.length - raw.replace(/^\s+/, '').length;
  const errorArea = document.getElementById('error-area');
  if (errorMark) { errorMark = null; syncEditor(); }
  const statusLine = document.getElementById('status-line');
  const resultsDiv = document.getElementById('results');
  errorArea.innerHTML = '';
  resultsDiv.innerHTML = '';
  statusLine.style.display = 'none';
  lastRun = null;
  if (!sql || !db) return;
  const start = performance.now();
  try {
    const results = db.exec(sql);
    lastRun = { sql, error: null, results };
    addToHistory(sql, true);
    const elapsed = (performance.now() - start).toFixed(1);
    statusLine.style.display = 'block';
    statusLine.textContent = T.executed(elapsed);
    renderResults(results);
  } catch (err) {
    lastRun = { sql, error: err.message || String(err), results: null };
    addToHistory(sql, false);
    showError(sql, err.message || String(err), lead);
  }
}

// ---------- Syntax-Highlighting ----------
const SQL_HL_KEYWORDS = new Set((
  'select from where group by order having limit offset distinct all as on using ' +
  'join inner left right full outer cross natural union intersect except ' +
  'and or not in exists between like glob is null isnull notnull escape ' +
  'case when then else end asc desc with recursive over partition ' +
  'insert into values update set delete create drop alter table view index ' +
  'primary key default collate cast true false nulls first last ' +
  'begin commit rollback pragma explain'
).split(' '));

const SQL_HL_RE = /(\/\*[\s\S]*?(?:\*\/|$))|(--[^\n]*)|('(?:[^']|'')*(?:'|$))|("(?:[^"]|"")*(?:"|$))|(\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\.\d+\b)|([A-Za-z_][A-Za-z0-9_]*)/g;

function sqlEsc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function highlightSql(text) {
  const re = new RegExp(SQL_HL_RE.source, 'g');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    out += sqlEsc(text.slice(last, m.index));
    const tok = sqlEsc(m[0]);
    if (m[1] || m[2]) out += '<span class="sql-com">' + tok + '</span>';
    else if (m[3]) out += '<span class="sql-str">' + tok + '</span>';
    else if (m[4]) out += tok; // "Bezeichner in Anfuehrungszeichen" bleibt normal
    else if (m[5]) out += '<span class="sql-num">' + tok + '</span>';
    else if (m[6]) {
      if (SQL_HL_KEYWORDS.has(m[6].toLowerCase())) {
        out += '<span class="sql-kw">' + tok + '</span>';
      } else if (/^\s*\(/.test(text.slice(re.lastIndex, re.lastIndex + 40))) {
        out += '<span class="sql-fn">' + tok + '</span>';
      } else {
        out += tok;
      }
    }
    last = re.lastIndex;
  }
  out += sqlEsc(text.slice(last));
  return out;
}

// ---------- Darkmode (Umschalter in theme.js) ----------
function erColors() {
  return currentTheme() === 'dark'
    ? { text: '#e8e8e8', box: '#1f1f1f', border: '#4a4a4a', count: '#6a6a6a',
        col: '#d0d0d0', colOff: '#555555', edge: '#4a4a4a', edgeDim: '#2a2a2a', edgeActive: '#ff7b72' }
    : { text: '#161616', box: '#ffffff', border: '#c9c9c9', count: '#bcbcbc',
        col: '#2a2a2a', colOff: '#c0c0c0', edge: '#d8d8d8', edgeDim: '#efefef', edgeActive: '#b3261e' };
}

document.addEventListener('themechange', () => {
  renderERDiagram(document.getElementById('sql-input').value);
});

// ---------- ChatGPT / Claude fragen ----------
let lastRun = null;

function tablesInQuery(sql) {
  const found = [];
  for (const name of ALL_TABLE_NAMES) {
    const re = new RegExp('(^|[^A-Za-z0-9_])' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^A-Za-z0-9_])', 'i');
    if (re.test(sql)) found.push(name);
  }
  return found;
}

function previewRows(res, n) {
  const lines = [res.columns.join(' | ')];
  res.values.slice(0, n).forEach(r => {
    lines.push(r.map(v => v === null ? 'NULL' : String(v).slice(0, 40)).join(' | '));
  });
  return lines.join('\n');
}

function buildAskPrompt() {
  const MAX_SQL = 2500;
  let sql = document.getElementById('sql-input').value.trim();
  const run = lastRun && lastRun.sql === sql ? lastRun : null;
  if (sql.length > MAX_SQL) sql = sql.slice(0, MAX_SQL) + T.truncated;

  const used = tablesInQuery(sql);
  const schema = used.map(t =>
    t + '(' + (TABLE_COLUMNS[t] || []).map(c => c.split(' ')[0]).join(', ') + ')'
  ).join('\n');

  let p = T.ask.intro;

  if (!sql) {
    p += T.ask.empty + T.ask.tables + ALL_TABLE_NAMES.join(', ');
    return p;
  }

  p += T.ask.query + sql + '\n\n';

  if (run && run.error) {
    p += T.ask.error + run.error + '\n\n';
  } else if (run && run.results) {
    if (run.results.length === 0) {
      p += T.ask.noRows;
    } else {
      const r = run.results[run.results.length - 1];
      p += T.ask.rows(r.values.length)
         + previewRows(r, 5) + '\n\n';
    }
  } else {
    p += T.ask.notRun;
  }

  if (schema) p += T.ask.schema + schema + '\n\n';
  else p += T.ask.tables + ALL_TABLE_NAMES.join(', ') + '\n\n';

  if (run && run.error) {
    p += T.ask.explainError;
  } else if (run && run.results && run.results.length === 0) {
    p += T.ask.explainEmpty;
  } else {
    p += T.ask.explainOk;
  }
  return p;
}

function setAskLinks() {
  const q = encodeURIComponent(buildAskPrompt());
  document.getElementById('ask-gpt').href = 'https://chatgpt.com/?q=' + q;
  document.getElementById('ask-claude').href = 'https://claude.ai/new?q=' + q;
}
['ask-gpt', 'ask-claude'].forEach(id => {
  const a = document.getElementById(id);
  // href kurz vor dem Oeffnen aktualisieren (auch fuer Mittelklick / Rechtsklick)
  ['mousedown', 'focus', 'touchstart'].forEach(ev => a.addEventListener(ev, setAskLinks));
  a.addEventListener('click', setAskLinks);
});

// ---------- Verlauf ----------
const HISTORY_KEY = 'mondial-history';
const HISTORY_MAX = 50;
let historyIndex = -1;    // -1 = aktueller Entwurf, 0 = neuester Eintrag
let historyDraft = '';

function loadHistory() {
  try {
    const h = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(h) ? h.filter(x => x && typeof x.sql === 'string') : [];
  } catch (e) { return []; }
}

function saveHistory(h) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h)); } catch (e) {}
}

function addToHistory(sql, ok) {
  const norm = s => s.replace(/\s+/g, ' ').trim();
  const h = loadHistory().filter(x => norm(x.sql) !== norm(sql));
  h.unshift({ sql, ok, t: Date.now() });
  saveHistory(h.slice(0, HISTORY_MAX));
  historyIndex = -1;
}

function setEditorText(text) {
  const ta = document.getElementById('sql-input');
  ta.value = text;
  syncEditor();
  updateViz(text);
  ta.focus();
  ta.setSelectionRange(text.length, text.length);
}

// dir = 1: aelter, dir = -1: neuer. Gibt false zurueck, wenn es nicht weitergeht.
function stepHistory(dir) {
  const h = loadHistory();
  if (!h.length) return false;
  const next = historyIndex + dir;
  if (next < -1 || next >= h.length) return true; // am Ende: Taste trotzdem schlucken
  if (historyIndex === -1) historyDraft = document.getElementById('sql-input').value;
  historyIndex = next;
  setEditorText(historyIndex === -1 ? historyDraft : h[historyIndex].sql);
  return true;
}

function timeAgo(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return T.justNow;
  if (s < 3600) return Math.floor(s / 60) + ' min';
  if (s < 86400) return Math.floor(s / 3600) + ' h';
  return Math.floor(s / 86400) + ' d';
}

function renderHistoryPanel() {
  const panel = document.getElementById('history-panel');
  const h = loadHistory();
  panel.innerHTML = '';
  if (!h.length) {
    panel.innerHTML = '<div class="history-empty">' + T.historyEmpty + '</div>';
    return;
  }
  h.forEach((item, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'history-item';
    b.title = item.sql;
    b.innerHTML = '<span class="h-dot ' + (item.ok ? 'ok' : 'err') + '"></span>'
      + '<span class="h-sql">' + escapeHtml(item.sql.replace(/\s+/g, ' ').trim()) + '</span>'
      + '<span class="h-time">' + timeAgo(item.t) + '</span>';
    b.onclick = () => {
      historyIndex = -1;
      setEditorText(item.sql);
      panel.style.display = 'none';
    };
    panel.appendChild(b);
  });
  const foot = document.createElement('div');
  foot.className = 'history-foot';
  foot.innerHTML = '<span>' + T.historyCount(h.length, HISTORY_MAX) + '</span>';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.textContent = T.historyClear;
  clear.onclick = (e) => {
    e.stopPropagation();
    saveHistory([]);
    historyIndex = -1;
    renderHistoryPanel();
  };
  foot.appendChild(clear);
  panel.appendChild(foot);
}

document.getElementById('history-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const panel = document.getElementById('history-panel');
  const open = panel.style.display !== 'none';
  if (!open) renderHistoryPanel();
  panel.style.display = open ? 'none' : 'block';
});
document.getElementById('history-panel').addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => {
  document.getElementById('history-panel').style.display = 'none';
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.getElementById('history-panel').style.display = 'none';
});

// ---------- Formatieren ----------
// sql-formatter laesst Operatoren wie LIKE/BETWEEN/IN klein; die ziehen wir hier nach.
function uppercaseKeywords(text) {
  const re = new RegExp(SQL_HL_RE.source, 'g');
  return text.replace(re, (tok, com1, com2, str, qid, num, word) =>
    word && SQL_HL_KEYWORDS.has(word.toLowerCase()) ? word.toUpperCase() : tok);
}

function formatEditor() {
  const ta = document.getElementById('sql-input');
  const msg = document.getElementById('tool-msg');
  msg.textContent = '';
  const sql = ta.value;
  if (!sql.trim()) return;
  let out;
  try {
    out = uppercaseKeywords(window.formatSqlite(sql)).replace(/\s+$/, '');
  } catch (err) {
    msg.textContent = T.formatFail;
    setTimeout(() => { msg.textContent = ''; }, 4000);
    return;
  }
  if (out === sql) return;
  ta.focus();
  ta.select();
  // insertText behaelt die Undo-Historie, Strg+Z macht das Formatieren rueckgaengig
  const ok = document.execCommand && document.execCommand('insertText', false, out);
  if (!ok || ta.value !== out) { ta.value = out; ta.dispatchEvent(new Event('input')); }
  ta.setSelectionRange(0, 0);
  ta.scrollIntoView({ block: 'nearest' });
}
document.getElementById('format-btn').addEventListener('click', formatEditor);

function syncEditor() {
  const ta = document.getElementById('sql-input');
  const hl = document.getElementById('sql-highlight');
  // Hoehe waechst mit dem Inhalt, damit nie ein eigener Scrollbalken entsteht
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
  // abschliessender Zeilenumbruch bleibt sonst unsichtbar
  const v = ta.value;
  if (errorMark && errorMark.value === v && errorMark.e <= v.length && errorMark.s < errorMark.e) {
    // Fehlerstelle unterstreichen, bis der Text geaendert wird
    hl.innerHTML = highlightSql(v.slice(0, errorMark.s))
      + '<span class="sql-err">' + highlightSql(v.slice(errorMark.s, errorMark.e)) + '</span>'
      + highlightSql(v.slice(errorMark.e)) + '\n';
  } else {
    errorMark = null;
    hl.innerHTML = highlightSql(v) + '\n';
  }
}
window.addEventListener('resize', syncEditor);

document.getElementById('run-btn').addEventListener('click', runQuery);
document.getElementById('sql-input').addEventListener('input', () => { syncEditor(); historyIndex = -1; });
document.getElementById('sql-input').addEventListener('input', (e) => {
  updateViz(e.target.value);
});
// ---------- Tab zum Einruecken ----------
const INDENT = '  '; // wie der Formatter: 2 Leerzeichen
let tabEscapes = false; // nach Escape darf Tab den Editor verlassen (Tastaturnutzer)

// Ersetzt von..bis durch text, behaelt dabei die Undo-Historie (Strg+Z)
function replaceRange(ta, from, to, text, selStart, selEnd) {
  ta.setSelectionRange(from, to);
  const expected = ta.value.slice(0, from) + text + ta.value.slice(to);
  const ok = document.execCommand && document.execCommand('insertText', false, text);
  if (!ok || ta.value !== expected) {
    ta.value = expected;
    ta.dispatchEvent(new Event('input'));
  }
  ta.setSelectionRange(selStart, selEnd);
}

function handleTab(ta, outdent) {
  const v = ta.value;
  const selStart = ta.selectionStart;
  const selEnd = ta.selectionEnd;
  const multiLine = v.slice(selStart, selEnd).includes('\n');

  // Einfacher Tab ohne Auswahl oder in einer Zeile: bis zum naechsten Tabstopp einfuegen
  if (!outdent && !multiLine) {
    const col = selStart - (v.lastIndexOf('\n', selStart - 1) + 1);
    const pad = INDENT.length - (col % INDENT.length);
    const text = ' '.repeat(pad);
    replaceRange(ta, selStart, selEnd, text, selStart + pad, selStart + pad);
    return;
  }

  // Alle betroffenen Zeilen ein- bzw. ausruecken
  const blockStart = v.lastIndexOf('\n', selStart - 1) + 1;
  // Endet die Auswahl direkt am Zeilenanfang, gehoert diese Zeile nicht mehr dazu
  const lastChar = selEnd > selStart && v[selEnd - 1] === '\n' ? selEnd - 1 : selEnd;
  let blockEnd = v.indexOf('\n', lastChar);
  if (blockEnd === -1) blockEnd = v.length;

  const lines = v.slice(blockStart, blockEnd).split('\n');
  const removed = []; // pro Zeile: wie viele Zeichen vorne dazukamen (+) oder wegfielen (-)
  const changed = lines.map(line => {
    if (!outdent) {
      removed.push(INDENT.length);
      return INDENT + line;
    }
    const lead = line.match(/^( {1,2}|\t)/);
    const n = lead ? lead[0].length : 0;
    removed.push(-n);
    return line.slice(n);
  });
  const text = changed.join('\n');
  if (text === v.slice(blockStart, blockEnd)) return;

  // Auswahl so mitziehen, dass sie auf demselben Text bleibt
  const firstDelta = removed[0];
  const totalDelta = removed.reduce((a, b) => a + b, 0);
  const newStart = selStart === blockStart ? blockStart : Math.max(blockStart, selStart + firstDelta);
  const newEnd = selEnd + totalDelta;
  replaceRange(ta, blockStart, blockEnd, text, newStart, Math.max(newStart, newEnd));
}

document.getElementById('sql-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    tabEscapes = true;
  } else if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing) {
    if (tabEscapes) { tabEscapes = false; return; } // Fokus darf weiterwandern
    e.preventDefault();
    handleTab(e.target, e.shiftKey);
    return;
  } else if (e.key !== 'Shift') {
    tabEscapes = false;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    runQuery();
  } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    if (stepHistory(e.key === 'ArrowUp' ? 1 : -1)) e.preventDefault();
  }
});

document.addEventListener('click', (e) => {
  const toggle = document.querySelector('.tables-toggle');
  if (toggle && toggle.open && !toggle.contains(e.target)) {
    toggle.removeAttribute('open');
  }
});

// ---------- Groesse per Ziehen ----------
// Drei Griffe: Unterkante des Editors, Trennlinie Editor/Diagramm, Unterkante des Diagramms.
// Werte werden begrenzt und im localStorage gemerkt. Doppelklick setzt zurueck.
const SIZE_KEY = 'mondial-sizes';
const SIZE_LIMITS = {
  editorH: [120, 1200],
  vizW: [340, 1100],
  erH: [220, 1400],
};
let sizes = {};

function clampSize(key, v) {
  const [lo, hi] = SIZE_LIMITS[key];
  return Math.round(Math.min(hi, Math.max(lo, v)));
}
function loadSizes() {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(SIZE_KEY) || '{}') || {}; } catch (e) { raw = {}; }
  const out = {};
  for (const k of Object.keys(SIZE_LIMITS)) {
    const v = Number(raw[k]);
    if (Number.isFinite(v) && v > 0) out[k] = clampSize(k, v);
  }
  return out;
}
function saveSizes() {
  try { localStorage.setItem(SIZE_KEY, JSON.stringify(sizes)); } catch (e) {}
}

// Breite der rechten Spalte so begrenzen, dass der Editor nicht zu schmal wird
function maxVizWidth() {
  const row = document.querySelector('.work-row');
  const w = row ? row.clientWidth : window.innerWidth;
  return Math.max(SIZE_LIMITS.vizW[0], Math.min(SIZE_LIMITS.vizW[1], w - 36 - 360));
}

function applySizes() {
  const ta = document.getElementById('sql-input');
  const row = document.querySelector('.work-row');
  if (ta) ta.style.minHeight = sizes.editorH ? sizes.editorH + 'px' : '';
  if (row) {
    if (sizes.vizW) {
      const w = Math.min(sizes.vizW, maxVizWidth());
      row.style.setProperty('--viz-w', w + 'px');
      row.classList.add('custom-split');
    } else {
      row.style.removeProperty('--viz-w');
      row.classList.remove('custom-split');
    }
  }
  erHeight = sizes.erH || ER_HEIGHT_DEFAULT;
  const svgEl = document.getElementById('er-svg');
  if (svgEl) svgEl.setAttribute('height', erHeight);
  syncEditor();
}

// Gemeinsame Zieh-Logik fuer alle Griffe (Maus, Stift, Touch)
function startResize(e, handle, axis, getStart, apply, done) {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const startPos = axis === 'x' ? e.clientX : e.clientY;
  const startVal = getStart();
  let frame = 0, lastPos = startPos;
  try { handle.setPointerCapture(e.pointerId); } catch (err) {}
  handle.classList.add('dragging');
  document.body.classList.add('resizing', 'resizing-' + axis);

  const move = (ev) => {
    lastPos = axis === 'x' ? ev.clientX : ev.clientY;
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; apply(startVal, lastPos - startPos); });
  };
  const end = () => {
    if (frame) { cancelAnimationFrame(frame); frame = 0; apply(startVal, lastPos - startPos); }
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    handle.removeEventListener('lostpointercapture', end);
    handle.classList.remove('dragging');
    document.body.classList.remove('resizing', 'resizing-x', 'resizing-y');
    done();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('lostpointercapture', end);
}

// Je Griff: aktuelle Groesse lesen, neue setzen
const RESIZERS = {
  'editor-resize': {
    key: 'editorH', axis: 'y',
    get: () => {
      const ta = document.getElementById('sql-input');
      return ta ? ta.getBoundingClientRect().height : 260;
    },
    set: (v) => { sizes.editorH = clampSize('editorH', v); applySizes(); },
  },
  'col-resize': {
    // Griff sitzt links der Spalte: nach links ziehen macht das Diagramm breiter
    key: 'vizW', axis: 'x', invert: true,
    get: () => {
      const col = document.querySelector('.viz-col');
      return col ? col.getBoundingClientRect().width : 560;
    },
    set: (v) => { sizes.vizW = Math.min(clampSize('vizW', v), maxVizWidth()); applySizes(); },
  },
  'er-resize': {
    key: 'erH', axis: 'y',
    get: () => {
      const svgEl = document.getElementById('er-svg');
      return svgEl ? svgEl.getBoundingClientRect().height : erHeight;
    },
    set: (v) => { sizes.erH = clampSize('erH', v); applySizes(); },
  },
};

function resizerFor(target) {
  const handle = target && target.closest ? target.closest('.resize-handle') : null;
  if (!handle || !RESIZERS[handle.id]) return null;
  return { handle, r: RESIZERS[handle.id] };
}

// Delegiert, weil der Diagramm-Griff bei jedem Neuzeichnen neu entsteht
document.addEventListener('pointerdown', (e) => {
  const hit = resizerFor(e.target);
  if (!hit) return;
  const { handle, r } = hit;
  startResize(e, handle, r.axis, r.get,
    (start, delta) => r.set(start + (r.invert ? -delta : delta)),
    saveSizes);
});
// Verhindert, dass der Diagramm-Griff ein Verschieben des Diagramms ausloest
document.addEventListener('mousedown', (e) => { if (resizerFor(e.target)) e.stopPropagation(); }, true);

document.addEventListener('dblclick', (e) => {
  const hit = resizerFor(e.target);
  if (!hit) return;
  delete sizes[hit.r.key];
  applySizes();
  saveSizes();
});

// Tastatur: Pfeiltasten aendern die Groesse in 20er-Schritten
document.addEventListener('keydown', (e) => {
  const hit = resizerFor(e.target);
  if (!hit) return;
  const { r } = hit;
  const keys = r.axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
  const i = keys.indexOf(e.key);
  if (i === -1) return;
  e.preventDefault();
  let step = i === 0 ? -20 : 20;
  if (r.invert) step = -step;
  r.set(r.get() + step);
  saveSizes();
});

window.addEventListener('resize', () => { if (sizes.vizW) applySizes(); });

(function setupResizers() {
  ['editor-resize', 'col-resize'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.title = T.resizeTitle;
  });
  sizes = loadSizes();
  erHeight = sizes.erH || ER_HEIGHT_DEFAULT;
  // applySizes erst in init(), nachdem der Editor befuellt ist
})();

// ---------- Start ----------
// Schema, Tabellenliste und Diagramm stehen sofort bereit, die Datenbank (ca. 3 MB) kommt hinterher.
(function init() {
  const tables = parseSchema(SCHEMA_TEXT);
  renderTableList(tables);
  ALL_TABLE_NAMES = tables.map(t => t.name);
  TABLE_COLUMNS = {};
  tables.forEach(t => { TABLE_COLUMNS[t.name] = t.columns; });

  // Abfrage aus dem Link übernehmen: /#q=SELECT…
  const m = location.hash.match(/^#q=(.*)$/s);
  if (m) {
    try { document.getElementById('sql-input').value = decodeURIComponent(m[1]); } catch (e) {}
  }
  applySizes(); // ruft auch syncEditor auf
  updateViz(document.getElementById('sql-input').value);

  const runBtn = document.getElementById('run-btn');
  const statusLine = document.getElementById('status-line');
  runBtn.disabled = true;
  statusLine.style.display = 'block';
  statusLine.textContent = T.dbLoading;

  Promise.all([
    initSqlJs({ locateFile: file => ASSET_URLS[file] }),
    fetch(ASSET_URLS['mondial.sqlite']).then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.arrayBuffer();
    }),
  ]).then(([SQL, buf]) => {
    db = new SQL.Database(new Uint8Array(buf));
    runBtn.disabled = false;
    statusLine.style.display = 'none';
    statusLine.textContent = '';
    updateViz(document.getElementById('sql-input').value);
  }).catch(err => {
    statusLine.textContent = T.dbFail(err.message);
  });
})();
