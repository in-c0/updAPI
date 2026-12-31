// Finds GraphQL operations and fragments inside source files of any language.
// It looks for the GraphQL keyword and matches braces, so it does not need a parser per language.
// Anything that looks like GraphQL but cannot be read is returned in `unread`: a caller must never treat it as clean.
import { parse, Source, visit } from 'graphql';

const NAME = String.raw`(?:\w|\$\{[^}]*\}|#\{[^}]*\}|%s|%\(\w+\)s)+`;
const START = new RegExp(String.raw`(?<![\w.$-])(query|mutation|subscription|fragment)\b(?:\s+${NAME})?(?:\s+on\s+[A-Za-z_]\w*)?\s*(?=[({@])`, 'g');
const HOST_KEYWORD = /\b(function|class|interface|enum|type|struct|def|fn|func|extends|implements|new|async|get|set|static)\s*\*?\s*$/;
// A query without a keyword, `{ shop { name } }`, right after an opening quote, a heredoc marker or the start of the file.
const SHORT = /(?<=(?:^|["'`]|<<[~-]?["']?\w+["']?[^\n]*\n)(?:\s|#[^\n]*\n|\/\*\s*graphql\s*\*\/)*)\{\s*(?:#[^\n]*\n\s*)*(?:__typename\s+)?(?:\w+\s*:\s*)?([A-Za-z_]\w*)\s*[({]/gi;
// `#name =` is a private field in JavaScript, not a comment.
const COMMENT_LINE = /^\s*(\/\/|#(?!\s*graphql|\{|\w+\s*=)|\*|--|<!--(?!.*-->)|\/\*(?!\s*graphql|.*\*\/))/i;

export const lineAt = (text, index) => text.slice(0, index).split('\n').length;
const linePrefix = (text, index) => text.slice(text.lastIndexOf('\n', index - 1) + 1, index);

/** True when the text at `index` sits in a comment of the host language. */
export function isCommented(text, index) {
  if (COMMENT_LINE.test(linePrefix(text, index))) return true;
  // Only a comment that starts its own line counts: `/*` also appears inside globs and strings.
  const open = [...text.slice(0, index).matchAll(/^\s*\/\*(?!\s*graphql)/gim)].at(-1);
  return Boolean(open) && !text.slice(open.index, index).includes('*/');
}

export function interpolationEnd(text, i) {
  let depth = 0;
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === '{') depth++;
    else if (text[j] === '}' && --depth === 0) return j;
  }
  return -1;
}
const isInterpolation = (text, i) => (text[i] === '$' || text[i] === '#') && text[i + 1] === '{';

function stringEnd(text, i) {
  const quote = text.startsWith('"""', i) ? '"""' : text[i] === '\\' ? '\\"' : '"';
  for (let j = i + quote.length; j < text.length; j++) {
    if (text.startsWith(quote, j)) return j + quote.length - 1;
    if (quote !== '"""' && text[j] === '\n') return -1;
    if (quote === '"' && text[j] === '\\') j++;
  }
  return -1;
}

/** Reads from the keyword to its closing brace. Comments are blanked, line breaks kept. Null when it never closes. */
function readBlock(text, from, knowsStrings) {
  let depth = 0, paren = 0, out = '';
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (isInterpolation(text, i)) {
      const end = interpolationEnd(text, i);
      if (end < 0) return null;
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (knowsStrings && (c === '"' || (c === '\\' && text[i + 1] === '"'))) {
      const end = stringEnd(text, i);
      if (end >= 0) { out += text.slice(i, end + 1); i = end; continue; }
    }
    if (c === '#') {
      while (i < text.length && text[i] !== '\n' && !text.startsWith('\\n', i)) { out += ' '; i++; }
      i--;
      continue;
    }
    out += c;
    if (c === '(') paren++;
    else if (c === ')') paren--;
    else if (paren === 0 && c === '{') depth++;
    else if (paren === 0 && c === '}' && --depth <= 0) return depth < 0 ? null : { end: i + 1, raw: out };
  }
  return null;
}

function replaceInterpolations(text, by) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const end = isInterpolation(text, i) ? interpolationEnd(text, i) : -1;
    if (end < 0) { out += text[i]; continue; }
    const inner = text.slice(i, end + 1);
    out += by || inner.replace(/[^\n]/g, ' ');
    i = end;
  }
  return out;
}

// Every rewrite keeps line breaks, so reported line numbers stay true.
const REWRITES = [
  (s) => replaceInterpolations(s),
  (s) => replaceInterpolations(s, '__typename'),
  (s) => s.replace(/\{\{/g, '{ ').replace(/\}\}/g, ' }'),
  (s) => replaceInterpolations(s.replace(/\\n/g, '  ').replace(/\\"/g, '"')),
];

function parsed(file, raw) {
  for (const rewrite of REWRITES) {
    try { return parse(new Source(rewrite(raw), file)).definitions[0]; } catch { /* try the next rewrite */ }
  }
  return null;
}

/** Host code such as `function query(a) {` or `query(a) {` is not GraphQL. */
function looksLikeGraphQL(text, m) {
  if (HOST_KEYWORD.test(linePrefix(text, m.index))) return false;
  const rest = text.slice(m.index + m[0].length);
  if (m[1] === 'fragment') return /\son\s/.test(m[0]);
  return rest[0] !== '(' || /^\(\s*(?:#[^\n]*\s*)*[$%#]/.test(rest);
}

/** Queries sent as text inside another query, as bulkOperationRunMutation does. */
function inside(file, line, def) {
  const found = [];
  visit(def, { StringValue(node) {
    if (!node.value.includes('{')) return;
    const inner = extract(file, node.value), by = line + node.loc.startToken.line - 2;
    for (const list of [inner.blocks, inner.unread]) for (const x of list) found.push({ ...x, line: x.line + by });
  } });
  return found;
}

export function extract(file, text) {
  const blocks = [], unread = [], commented = [], ranges = [];
  START.lastIndex = 0;
  let m;
  while ((m = START.exec(text))) {
    if (!looksLikeGraphQL(text, m)) continue;
    const line = lineAt(text, m.index);
    const commentedOut = isCommented(text, m.index);
    let found, def;
    for (const knowsStrings of [true, false]) {
      const attempt = readBlock(text, m.index, knowsStrings);
      if (!attempt) continue;
      found ??= attempt;
      def = parsed(file, attempt.raw);
      if (def) { found = attempt; break; }
    }
    if (commentedOut) {
      commented.push({ file, line });
    } else if (def) {
      blocks.push({ file, line, def, raw: found.raw });
      for (const x of inside(file, line, def)) (x.def ? blocks : unread).push(x);
      if (/[$#]\{/.test(found.raw.slice(m[0].length))) unread.push({ file, line, why: 'part of this query is filled in at runtime' });
    } else {
      unread.push({ file, line, why: 'this looks like GraphQL but could not be parsed' });
    }
    // An unparsed block may hold a readable one further in, so only a parsed block is stepped over.
    if (def) { ranges.push([m.index, found.end]); START.lastIndex = found.end; }
  }
  for (const m of text.matchAll(SHORT)) {
    if (ranges.some(([a, b]) => m.index >= a && m.index < b) || isCommented(text, m.index)) continue;
    const line = lineAt(text, m.index), found = readBlock(text, m.index, true) || readBlock(text, m.index, false);
    const def = found && parsed(file, found.raw);
    // Other text can start with a brace too, so the caller keeps these only when `root` is a Shopify field.
    if (def) { blocks.push({ file, line, def, raw: found.raw, short: true }); ranges.push([m.index, found.end]); }
    if (!def || /[$#]\{/.test(found.raw)) unread.push({ file, line, root: m[1], why: def ? 'part of this query is filled in at runtime' : 'this looks like GraphQL but could not be parsed' });
  }
  return { blocks, unread, commented, ranges };
}
