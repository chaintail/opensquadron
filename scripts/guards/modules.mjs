// Tokenize imports without evaluating source. Comments and ordinary strings cannot
// invent edges. Literal dynamic imports/require and re-exports are edges too.
export function tokens(source) {
  const out = [];
  let i = 0;
  const lex = (inExpression = false) => {
    let braces = 0;
    while (i < source.length) {
      const start = i, c = source[i];
      if (/\s/.test(c)) { i++; continue; }
      if (inExpression && c === '}' && braces === 0) { i++; return; }
      if (c === '{') braces++;
      if (c === '}') braces--;
      if (source.startsWith('//', i)) { i = source.indexOf('\n', i); if (i < 0) { i = source.length; return; } continue; }
      if (source.startsWith('/*', i)) { const end = source.indexOf('*/', i + 2); i = end < 0 ? source.length : end + 2; continue; }
      if (c === '"' || c === "'" || c === '`') {
        const quote = c; let value = '', dynamic = false; i++;
        while (i < source.length && source[i] !== quote) {
          if (quote === '`' && source.startsWith('${', i)) {
            // Template expressions execute code and may import server modules.
            dynamic = true; i += 2; lex(true); continue;
          }
          if (source[i] === '\\') {
            i++; const escaped = source[i++];
            if (escaped === 'u' && /^[0-9a-f]{4}$/i.test(source.slice(i, i + 4))) {
              value += String.fromCharCode(parseInt(source.slice(i, i + 4), 16)); i += 4;
            } else if (escaped === 'x' && /^[0-9a-f]{2}$/i.test(source.slice(i, i + 2))) {
              value += String.fromCharCode(parseInt(source.slice(i, i + 2), 16)); i += 2;
            } else value += escaped ?? '';
          } else value += source[i++];
        }
        i++; out.push({ kind: dynamic ? 'template' : 'string', value, start }); continue;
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
