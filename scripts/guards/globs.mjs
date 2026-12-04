// Deliberately small, documented glob language: *, ?, and ** as a whole segment.
// Compile to an epsilon NFA so overlap is checked even for paths not yet created.
const NON_SLASH = Symbol('non-slash');
const ANY = Symbol('any');

function automaton(pattern) {
  if (!pattern || pattern.startsWith('/') || pattern.includes('\\') ||
      pattern.split('/').some((p) => !p || p === '.' || p === '..') ||
      /[\s\[\]{}!]/.test(pattern)) throw new Error(`unsupported ownership glob: ${pattern}`);
  const states = [{ edges: [], epsilon: [] }];
  let current = 0;
  const next = () => { states.push({ edges: [], epsilon: [] }); return states.length - 1; };
  const literal = (label) => { const n = next(); states[current].edges.push([label, n]); current = n; };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      if ((i > 0 && pattern[i - 1] !== '/') ||
          (i + 2 < pattern.length && pattern[i + 2] !== '/')) throw new Error(`bad ** segment: ${pattern}`);
      if (pattern[i + 2] === '/') {
        // Zero or more non-empty path segments followed by '/'.
        const end = next(), body = next();
        states[current].epsilon.push(end);
        states[current].edges.push([NON_SLASH, body]);
        states[body].edges.push([NON_SLASH, body], ['/', current]);
        current = end; i += 2;
      } else {
        const end = next();
        states[current].epsilon.push(end);
        states[current].edges.push([ANY, current]); current = end; i++;
      }
    } else if (c === '*') {
      const end = next(); states[current].epsilon.push(end);
      states[current].edges.push([NON_SLASH, current]); current = end;
    } else literal(c === '?' ? NON_SLASH : c);
  }
  return { states, end: current };
}

const compatible = (a, b) => a === b || a === ANY || b === ANY ||
  (a === NON_SLASH && b !== '/') || (b === NON_SLASH && a !== '/');

export function overlaps(left, right) {
  const a = automaton(left), b = automaton(right);
  const queue = [[0, 0]], seen = new Set();
  while (queue.length) {
    const [x, y] = queue.pop(), key = `${x}:${y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (x === a.end && y === b.end) return true;
    for (const n of a.states[x].epsilon) queue.push([n, y]);
    for (const n of b.states[y].epsilon) queue.push([x, n]);
    for (const [p, n] of a.states[x].edges) for (const [q, m] of b.states[y].edges) {
      if (compatible(p, q)) queue.push([n, m]);
    }
  }
  return false;
}

export function matches(pattern, path) {
  const a = automaton(pattern);
  let states = new Set([0]);
  const closure = (set) => {
    const pending = [...set];
    while (pending.length) for (const n of a.states[pending.pop()].epsilon) {
      if (!set.has(n)) { set.add(n); pending.push(n); }
    }
    return set;
  };
  closure(states);
  for (const c of path) {
    const following = new Set();
    for (const n of states) for (const [label, target] of a.states[n].edges) {
      if (label === c || label === ANY || (label === NON_SLASH && c !== '/')) following.add(target);
    }
    states = closure(following);
  }
  return states.has(a.end);
}

export function parseOwners(text) {
  const owners = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z]+-[0-9A-Za-z]+): (.+)$/.exec(line);
    if (!match) continue;
    if (owners.has(match[1])) throw new Error(`duplicate owner: ${match[1]}`);
    const patterns = match[2].split(/\s+/).filter((p) => !p.startsWith('owner:'));
    patterns.forEach(automaton);
    owners.set(match[1], patterns);
  }
  if (!owners.size) throw new Error('OWNERS.md has no ownership records');
  return owners;
}
