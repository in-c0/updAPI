// Finds GraphQL in source files of any language, in two independent passes.
//   1. Read: every operation, fragment and bare selection that can be parsed becomes a block.
//   2. Census: everything else that looks like part of a Shopify query is returned in `unread`.
// A caller may only call a scan clear when `unread` is empty. Comments are a label here, never a reason to skip.
import { parse, Source, visit } from 'graphql';

const FILLED = String.raw`\$\{[^}]*\}|#\{[^}]*\}`;
const SPACE = String.raw`(?:\s|\\[nrt]|,|#(?!\{)[^\n]*\n)*`;
const NAME = String.raw`(?:\w|${FILLED}|\{\w[^{}]*\}|%s|%\(\w+\)s)+`;
/** What can sit between two parts of one query: space, a filled-in value, or a string that is joined to the next. */
const GAP = String.raw`(?:\s|\\[nrt]|,|#(?!\{)[^\n]*\n|${FILLED}|["'\x60]\s*[+.&]?\s*(?:[^"'\x60;{}()\n]{1,80}[+.&]\s*)?["'\x60])*`;
const BEFORE = String.raw`(?:(?<![\w.$-])|(?<=\\[nrt]))`;

const KEYWORD = new RegExp(String.raw`${BEFORE}(query|mutation|subscription|fragment)(?!\w)`, 'g');
const OPERATION_HEAD = new RegExp(String.raw`^${SPACE}(${NAME})?${GAP}(?:@\w+${GAP})?([({])`);
const FRAGMENT_HEAD = new RegExp(String.raw`^${SPACE}${NAME}${SPACE}(?<=\s|[nrt])on(?!\w)${SPACE}\w+${GAP}(?:@\w+${GAP})?([({])`);
const SPLIT_FRAGMENT = /^(?![\w.:=(])[^;]{0,200}?(?<!\w)on(?!\w)[^;]{0,200}?\{/;
const VARIABLES = new RegExp(String.raw`^\(${SPACE}(?:"[^"\n]*"${SPACE}|"""[^]*?"""${SPACE})?\$\w`);
const FILLED_VARIABLES = new RegExp(String.raw`^\([^()]{0,600}\)${GAP}[{@]`);
const NAMELESS_FILLED = new RegExp(String.raw`^\(\s*(?:${FILLED}|%|#|["'\x60]\s*[+.&]|\{[^{}]+\}\)\s*\{\{)`);
const HOST_KEYWORD = /(?:\b(?:function|class|interface|enum|type|struct|def|fn|func|fun|extends|implements|new|async|get|set|static|if|while|for|switch|in|range|not|and|or|const|let|var|import|from)\s*\*?|&&|\|\||!|==)\s*$/;

const TAIL = String.raw`(?:${GAP}@\w+\s*(?:\([^)]*\))?)?${GAP}`;
const WORD = new RegExp(String.raw`${BEFORE}([A-Za-z_]\w*)(?=${TAIL}[({])`, 'g');
const TO_BRACKET = new RegExp(String.raw`^${TAIL}`);
const ARGUMENT = new RegExp(String.raw`^\(${GAP}(\w+)${SPACE}:${SPACE}(?:[$#%{"'\x60\[\d\\-]|true|false|null|[A-Z][A-Z_\d]+(?!\w))`);
const FILLED_ARGUMENTS = new RegExp(String.raw`^\(\s*(?:${FILLED}|%|\{\w+\}\)|["'\x60]\s*[+.&])`);
const FIRST_FIELD = new RegExp(String.raw`^\{\{?${SPACE}(?:(\.\.\.|[$%]|#\{|["'\x60]\s*[+.&])|(?:\w+${SPACE}:${SPACE})?(\w+))`);
// Words every Shopify query is full of, so a piece of a query shows itself even when its start was not recognised.
const PIECE = new RegExp(String.raw`${BEFORE}(?:edges|nodes|node|userErrors|pageInfo)${TAIL}\{\{?${SPACE}(?:\.\.\.|[$%]\{?|\w+${SPACE}(?=[\w{}"'\x60]|\.\.\.))|\.\.\.\s*on\s+\w+\s*\{`, 'g');
const TUPLE = /(?<![\w.$])(\w+)["']?\s*:\s*\[\s*\{[^{}]*\}\s*,\s*\{\s*["']?\w+["']?\s*:\s*(?:true|1\b|\{|\[)/g;
const KEYED = /(?<![\w.$])(\w+)["']?\s*:\s*(?:\[\s*\{|\{\s*["']?__)/g;
const NAMED = /\boperation(?:Name)?["']?\s*:\s*["'](\w+)["']/g;
const OTHER_FORMS = [
  [/(?<!\w)__args(?!\w)/g, 'a query builder is used, and its calls are not read'],
  [/["']?kind["']?\s*:\s*["']Document["']/g, 'a compiled query is stored here as data, and is not read'],
];

// Only used to say that something looks commented out. It can be wrong, so nothing is left out because of it.
const COMMENT_LINE = /^\s*(\/\/|#(?!\s*graphql|\{|\[|\w+\s*[=:(<])|\*(?!\/|\s*\w+\s*\()|--(?!\w)|<!--(?!.*-->)|\/\*(?!\s*graphql|.*\*\/))/i;
const COMMENT_PREFIX = /^([ \t]*)(\/\/|#|\*|--)/gm;

const MAX_BLOCK = 100_000;
const linePrefix = (text, index) => text.slice(text.lastIndexOf('\n', index - 1) + 1, index);

/** Returns index => line number, without counting from the top each time. */
export function lines(text) {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (index) => {
    let low = 0, high = starts.length;
    while (high - low > 1) { const mid = (low + high) >> 1; if (starts[mid] <= index) low = mid; else high = mid; }
    return low + 1;
  };
}

export function looksCommented(text, index) {
  if (COMMENT_LINE.test(linePrefix(text, index))) return true;
  const open = [...text.slice(Math.max(0, index - MAX_BLOCK), index).matchAll(/^\s*\/\*(?!\s*graphql)/gim)].at(-1);
  return Boolean(open) && !text.slice(Math.max(0, index - MAX_BLOCK) + open.index, index).includes('*/');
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
const blank = (s) => s.replace(/[^\n]/g, ' ');

function stringEnd(text, i) {
  const quote = text.startsWith('"""', i) ? '"""' : text[i] === '\\' ? '\\"' : '"';
  for (let j = i + quote.length; j < text.length; j++) {
    if (text.startsWith(quote, j)) return j + quote.length - 1;
    if (quote !== '"""' && text[j] === '\n') return -1;
    if (quote === '"' && text[j] === '\\') j++;
  }
  return -1;
}

/**
 * Reads from `from` to the brace that closes it, or returns null. `raw` has the same length as the text it came from.
 * `doubled` is for languages where {{ is a brace and {x} is a filled-in value, such as Python f-strings.
 */
function readBlock(text, from, { strings, doubled }) {
  let depth = 0, paren = 0, out = '', filled = false;
  const stop = Math.min(text.length, from + MAX_BLOCK);
  for (let i = from; i < stop; i++) {
    const c = text[i];
    if (!doubled && isInterpolation(text, i)) {
      const end = interpolationEnd(text, i);
      if (end < 0) return null;
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (doubled && (c === '{' || c === '}')) {
      if (text[i + 1] !== c) {
        const end = c === '{' ? text.indexOf('}', i) : -1;
        if (end < 0) return null;
        out += blank(text.slice(i, end + 1));
        // Inside quotes it is only the text of a value.
        filled ||= (linePrefix(text, i).match(/(?<!")"(?!")/g) || []).length % 2 === 0;
        i = end;
        continue;
      }
      out += c === '{' ? '{ ' : ' }';
      i++;
    } else {
      if (strings && (c === '"' || (c === '\\' && text[i + 1] === '"'))) {
        const end = stringEnd(text, i);
        if (end >= 0) { out += text.slice(i, end + 1); i = end; continue; }
      }
      if (c === '#') {
        while (i < stop && text[i] !== '\n' && !text.startsWith('\\n', i)) { out += ' '; i++; }
        i--;
        continue;
      }
      out += c;
    }
    if (c === '(') paren++;
    else if (c === ')') paren--;
    else if (paren === 0 && c === '{') depth++;
    else if (paren === 0 && c === '}' && --depth <= 0) return depth < 0 ? null : { end: i + 1, raw: out, filled };
  }
  return null;
}

function replaceInterpolations(text, by) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const end = isInterpolation(text, i) ? interpolationEnd(text, i) : -1;
    if (end < 0) { out += text[i]; continue; }
    out += by || blank(text.slice(i, end + 1));
    i = end;
  }
  return out;
}

// Every rewrite keeps line breaks, so reported line numbers stay true.
const unescape = (s) => s.replace(/\\[nrt]/g, '  ').replace(/\\"/g, '"');
const REWRITES = [
  (s) => replaceInterpolations(s),
  (s) => replaceInterpolations(s, '__typename'),
  (s) => replaceInterpolations(unescape(s)),
];

function parsed(file, raw, filled) {
  for (const rewrite of REWRITES) {
    let body = rewrite(raw);
    if (filled) body = body.replace(/\(\s*\)/g, blank);
    try {
      const { definitions } = parse(new Source(body, file));
      if (definitions.length === 1) return definitions[0];
    } catch { /* try the next rewrite */ }
  }
  return null;
}

/** Is a value filled in anywhere but the operation's name or the text of a quoted value? */
const filledIn = (raw) => /[$#]\{/.test(raw.replace(/"(?:\\.|[^"\\\n])*"/g, ''));

function read(file, text, from, headEnd, doubled) {
  const modes = doubled ? [{ strings: false, doubled: true }] : [{ strings: true }, { strings: false }];
  let found = null;
  for (const mode of modes) {
    const block = readBlock(text, from, mode);
    if (!block) continue;
    const filled = block.filled || filledIn(block.raw.slice(headEnd - from));
    const def = parsed(file, block.raw, filled || doubled || /[$#]\{/.test(block.raw));
    if (def) return { ...block, filled, def, doubled };
    found ??= { ...block, filled };
  }
  return found;
}

/** The end of a GraphQL head that starts right after the keyword at `at`, or -1 for host code such as `function query(a) {`. */
function head(text, keyword, at) {
  if (HOST_KEYWORD.test(linePrefix(text, at - keyword.length))) return -1;
  const rest = text.slice(at, at + 1500);
  const m = rest.match(keyword === 'fragment' ? FRAGMENT_HEAD : OPERATION_HEAD);
  if (!m) return -1;
  const bracket = m[0].length - 1;
  // `query: {`, `"query" + x` and `query, {` are host code; a name or a space comes first in GraphQL.
  if (/^["'`,]/.test(rest)) return -1;
  if (m.at(-1) === '{') return at + bracket;
  const after = rest.slice(bracket);
  const named = keyword === 'fragment' || m[1];
  const graphql = VARIABLES.test(after) || (named ? FILLED_VARIABLES.test(after) : NAMELESS_FILLED.test(after));
  return graphql ? at + bracket : -1;
}

/** Steps back over an alias, space and comments to the brace that opens a selection with no keyword. */
function bareStart(text, index) {
  let before = text.slice(Math.max(0, index - 2000), index).replace(/\w+\s*:\s*$/, '');
  const trim = () => { for (let last; last !== before;) { last = before; before = before.replace(/(?:\s|\\[nrt])+$/, '').replace(/(^|[\n`"'])[ \t]*#(?!\{)[^\n]*$/, '$1').replace(/(?<![\w])__typename$/, ''); } };
  trim();
  if (!before.endsWith('{')) return null;
  const doubled = before.endsWith('{{');
  before = before.slice(0, doubled ? -2 : -1);
  const at = Math.max(0, index - 2000) + before.length;
  trim();
  return /[\w)]$/.test(before) && !/<<[~-]?\w+$/.test(before) ? null : { at, doubled };
}

/** Queries sent as text inside another query, as bulkOperationRunMutation does. */
function inside(file, line, def, roots) {
  const blocks = [], unread = [];
  visit(def, { StringValue(node) {
    if (!node.value.includes('{')) return;
    const inner = extract(file, node.value, roots), by = line + node.loc.startToken.line - 2;
    blocks.push(...inner.blocks.map((b) => ({ ...b, line: b.line + by })));
    unread.push(...inner.unread.map((u) => ({ ...u, line: u.line + by })));
  } });
  return { blocks, unread };
}

/** roots: Map of root field name => { mutation, args: Set, fields: Set }, over every schema that is compared. */
export function extract(file, text, roots) {
  const blocks = [], unread = [], covered = [];
  const lineAt = lines(text);
  const isCovered = (i) => covered.some(([a, b]) => i >= a && i < b);
  const miss = (index, why) => unread.push({ file, line: lineAt(index), why });
  const keep = (index, found, commented) => {
    const line = lineAt(index);
    blocks.push({ file, line, def: found.def, raw: text.slice(index, found.end), blanked: found.raw, doubled: Boolean(found.doubled), commented });
    if (found.filled) miss(index, 'part of this query is filled in at runtime');
    const nested = inside(file, line, found.def, roots);
    blocks.push(...nested.blocks);
    unread.push(...nested.unread);
    covered.push([index, found.end]);
  };

  KEYWORD.lastIndex = 0;
  let m;
  while ((m = KEYWORD.exec(text))) {
    const headEnd = head(text, m[1], KEYWORD.lastIndex);
    if (headEnd < 0) {
      if (m[1] === 'fragment' && SPLIT_FRAGMENT.test(text.slice(KEYWORD.lastIndex, KEYWORD.lastIndex + 500))) miss(m.index, 'this looks like a fragment joined from pieces');
      continue;
    }
    const commented = looksCommented(text, m.index);
    const doubled = text.startsWith('{{', headEnd) || (text[headEnd] === '(' && /^\([^()]*\)\s*\{\{/.test(text.slice(headEnd, headEnd + 1500)));
    let found = read(file, text, m.index, headEnd, doubled);
    if (!found?.def && commented) {
      const end = m.index + MAX_BLOCK;
      const uncommented = blank(text.slice(0, m.index)) + text.slice(m.index, end).replace(COMMENT_PREFIX, (all) => blank(all));
      found = read(file, uncommented, m.index, headEnd, doubled) || found;
    }
    if (found?.def) { keep(m.index, found, commented); KEYWORD.lastIndex = found.end; continue; }
    miss(m.index, 'this looks like GraphQL but could not be parsed');
    // The census below need not list the same query again. A readable one further in is still read.
    if (found) covered.push([m.index, found.end]);
  }

  for (m of text.matchAll(WORD)) {
    const root = roots.get(m[1]), at = m.index + m[1].length;
    if (!root || isCovered(m.index)) continue;
    const rest = text.slice(at, at + 1500).replace(TO_BRACKET, '');
    const first = rest.match(FIRST_FIELD);
    const graphql = rest[0] === '('
      ? root.args.has(rest.match(ARGUMENT)?.[1]) || (FILLED_ARGUMENTS.test(rest) && (root.mutation || bareStart(text, m.index)))
      : m[1] !== 'return' && first && (first[1] || root.fields.has(first[2]) || first[2] === '__typename');
    // Shopify has a field named `return`; `return {` is almost always host code, and its selection is caught below.
    if (!graphql || HOST_KEYWORD.test(linePrefix(text, m.index))) continue;
    const start = root.mutation ? null : bareStart(text, m.index);
    const found = start && read(file, text, start.at, start.at, start.doubled);
    if (found?.def) keep(start.at, found, looksCommented(text, start.at));
    else miss(m.index, `part of a query outside any that could be read: ${m[1]}`);
  }
  for (m of text.matchAll(PIECE)) if (!isCovered(m.index) && !HOST_KEYWORD.test(linePrefix(text, m.index))) miss(m.index, 'this looks like part of a query, but not one that could be read');
  for (const [form, wanted] of [[TUPLE, () => true], [KEYED, (r) => r.mutation], [NAMED, (r) => r.mutation]]) {
    for (m of text.matchAll(form)) { const root = roots.get(m[1]); if (root && wanted(root) && !isCovered(m.index)) miss(m.index, `written with a query builder: ${m[1]}`); }
  }
  for (const [form, why] of OTHER_FORMS) for (m of text.matchAll(form)) if (!isCovered(m.index)) miss(m.index, why);
  return { blocks, unread };
}
