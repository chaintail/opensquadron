// Tokenize imports without evaluating source. Comments and ordinary strings cannot
// invent edges. Literal dynamic imports/require and re-exports are edges too.
// A slash in an expression position can start a pattern. In particular /\//g is
// not a comment, and the quote in /["]/ does not start a string. Leave ambiguous
// division and malformed patterns visible. Only the copy scanner opts into this.
function patternEnd(source, start, previous, before) {
  if (previous) {
    const { kind, value } = previous;
    const prefix = kind === 'punct' && (
      '([{,;:=!?&|^~%*/'.includes(value) ||
      ((value === '+' || value === '-') && before?.value !== value) ||
      (value === '>' && before?.value === '='));
    const keyword = kind === 'word' && before?.value !== '.' &&
      /^(?:return|throw|case|void|typeof|delete|new|yield|await|in|instanceof|else|do)$/.test(value);
    if (!prefix && !keyword) return;
  }
  let bracket = false;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (/[\r\n\u2028\u2029]/.test(ch)) return;
    if (ch === '\\') { i++; continue; }
    if (ch === '[') bracket = true;
    if (ch === ']') bracket = false;
    if (ch === '/' && !bracket) {
      i++;
      while (/[a-z]/i.test(source[i] ?? '')) i++;
      return i;
    }
  }
}

export function tokens(source, { scriptCopy = false, onComment } = {}) {
  const out = [];
  let i = 0;
  const lex = (inExpression = false) => {
    const first = out.length;
    let braces = 0;
    while (i < source.length) {
      const start = i, c = source[i];
      if (/\s/.test(c)) { i++; continue; }
      if (inExpression && c === '}' && braces === 0) { i++; return; }
      if (c === '{') braces++;
      if (c === '}') braces--;
      if (source.startsWith('//', i)) {
        i = source.indexOf('\n', i);
        if (i < 0) i = source.length;
        onComment?.(start, i); continue;
      }
      if (source.startsWith('/*', i)) {
        const end = source.indexOf('*/', i + 2);
        i = end < 0 ? source.length : end + 2;
        onComment?.(start, i); continue;
      }
      if (scriptCopy && c === '/') {
        const end = patternEnd(source, i, out.length > first ? out.at(-1) : undefined, out.at(-2));
        if (end !== undefined) {
          i = end;
          out.push({ kind: 'regexp', value: source.slice(start, end), start });
          continue;
        }
      }
      if (c === '"' || c === "'" || c === '`') {
        const quote = c; let value = '', dynamic = false, fragments, last = 0; i++;
        while (i < source.length && source[i] !== quote) {
          if (quote === '`' && source.startsWith('${', i)) {
            // Template expressions execute code and may import server modules.
            if (scriptCopy) { (fragments ??= []).push(value.slice(last)); last = value.length; }
            dynamic = true; i += 2; lex(true); continue;
          }
          if (source[i] === '\\') {
            i++; const escaped = source[i++];
            if (escaped === 'u' && /^[0-9a-f]{4}$/i.test(source.slice(i, i + 4))) {
              value += String.fromCharCode(parseInt(source.slice(i, i + 4), 16)); i += 4;
            } else if (escaped === 'x' && /^[0-9a-f]{2}$/i.test(source.slice(i, i + 2))) {
              value += String.fromCharCode(parseInt(source.slice(i, i + 2), 16)); i += 2;
            } else if (scriptCopy && escaped === 'u' && source[i] === '{') {
              const match = /^\{([a-f0-9]{1,6})\}/i.exec(source.slice(i, i + 8));
              if (match && parseInt(match[1], 16) <= 0x10ffff) {
                value += String.fromCodePoint(parseInt(match[1], 16)); i += match[0].length;
              } else value += escaped;
            } else if (scriptCopy && /[nrtbfv0]/.test(escaped ?? '')) value += ' ';
            else if (scriptCopy && (escaped === '\n' || escaped === '\r')) {
              if (escaped === '\r' && source[i] === '\n') i++;
            } else value += escaped ?? '';
          } else value += source[i++];
        }
        i++;
        const token = { kind: dynamic ? 'template' : 'string', value, start };
        if (fragments) token.fragments = [...fragments, value.slice(last)];
        out.push(token); continue;
      }
      if (/[A-Za-z_$]/.test(c)) {
        i++; while (i < source.length && /[\w$]/.test(source[i])) i++;
        out.push({ kind: 'word', value: source.slice(start, i), start }); continue;
      }
      out.push({ kind: 'punct', value: c, start }); i++;
    }
  };
  lex();
  return out;
}

export function imports(source) {
  const list = [], t = tokens(source);
  const add = (token, typeOnly = false) => list.push({ specifier: token?.kind === 'string' ? token.value : undefined,
    typeOnly, start: token?.start ?? 0 });
  for (let i = 0; i < t.length; i++) {
    const token = t[i];
    if (token.kind !== 'word' || (t[i - 1]?.value === '.' && token.value !== 'require')) continue;
    if (token.value === 'require' && t[i + 1]?.value === '(') { add(t[i + 2]); continue; }
    if (!['import', 'export'].includes(token.value)) continue;
    if (t[i + 1]?.value === '.') continue; // import.meta
    if (token.value === 'import' && t[i + 1]?.value === '(') { add(t[i + 2]); continue; }
    if (token.value === 'import' && t[i + 1]?.kind === 'string') { add(t[i + 1]); continue; }
    if (token.value === 'export' && !['type', '*', '{'].includes(t[i + 1]?.value)) continue;
    const typeOnly = t[i + 1]?.value === 'type';
    for (let j = i + 1; j < t.length && ![';', 'import', 'export'].includes(t[j].value); j++) {
      if (t[j].value === 'from' && t[j + 1]?.kind === 'string') {
        const clause = t.slice(i + 1, j).map((v) => v.value).join(' ');
        const inlineTypes = /^\{\s*type\b/.test(clause) && clause.slice(1, -1).split(',').filter((p) => p.trim()).every((p) => /^\s*type\b/.test(p));
        add(t[j + 1], typeOnly || inlineTypes); break;
      }
      // TS import X = require('...') is picked up by the require case.
    }
  }
  return list;
}
