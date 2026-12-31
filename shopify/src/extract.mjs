// Finds GraphQL operations and fragments inside source files of any language.
// It looks for the GraphQL keyword and matches braces, so it does not need a parser per language.
import { parse, Source } from 'graphql';

const START = /\b(query|mutation|subscription|fragment)\b(?:\s+[A-Za-z_]\w*)?(?:\s+on\s+[A-Za-z_]\w*)?\s*(?=[({@])/g;

function blockEnd(text, from) {
  let depth = 0, seen = false, paren = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '$' && text[i + 1] === '{') {
      const close = text.indexOf('}', i);
      if (close < 0) return -1;
      i = close;
    } else if (c === '(') paren++;
    else if (c === ')') paren--;
    else if (paren === 0 && c === '{') { depth++; seen = true; }
    else if (paren === 0 && c === '}') { if (--depth === 0 && seen) return i + 1; if (depth < 0) return -1; }
  }
  return -1;
}

const blank = (s) => s.replace(/[^\n]/g, ' ');

// Every rewrite keeps line breaks, so reported line numbers stay true.
const REWRITES = [
  (s) => s.replace(/\$\{[^}]*\}/g, blank),
  (s) => s.replace(/\$\{[^}]*\}/g, '__typename'),
  (s) => s.replace(/\{\{/g, '{ ').replace(/\}\}/g, ' }'),
  (s) => s.replace(/\\n/g, '  ').replace(/\\"/g, '"'),
];

export function extract(file, text) {
  const blocks = [], unreadable = [];
  START.lastIndex = 0;
  let m;
  while ((m = START.exec(text))) {
    const end = blockEnd(text, m.index);
    if (end < 0) continue;
    const raw = text.slice(m.index, end);
    const line = text.slice(0, m.index).split('\n').length;
    let doc;
    for (const rewrite of REWRITES) {
      try { doc = parse(new Source(rewrite(raw), file)); break; } catch { /* try the next rewrite */ }
    }
    if (doc) {
      for (const def of doc.definitions) blocks.push({ file, line, def, raw });
      START.lastIndex = end;
    } else if (/^(query|mutation|subscription)\s+\w+\s*[({]|^fragment\s+\w+\s+on\s/.test(raw)) {
      unreadable.push({ file, line });
    }
  }
  return { blocks, unreadable };
}
