#!/usr/bin/env node
/**
 * Source-constraint guard for `apps/web/src` — the half of AGENTS.md
 * §"Constraints that aren't negotiable" that ESLint structurally cannot see.
 *
 * Division of labour (AECI-549). ESLint owns the TypeScript AST: imports,
 * identifiers, member access, string and template literals. That covers `.ts`,
 * including inline component templates, because those are template literals.
 * It does NOT cover two places real violations hide:
 *
 *   1. Tailwind class strings in *external* `.html` templates. The Angular
 *      ESLint template processor parses them into a template AST and does not
 *      expose class names as lintable string literals.
 *   2. Selectors and at-rules in `.css`. Nothing in the toolchain lints CSS —
 *      there is no stylelint in this repo.
 *   3. Rendered copy in *external* `.html` templates. The ESLint em dash rule
 *      reads `.ts` literals only, so template text is unchecked there (AECI-1915).
 *
 * A line scanner is the only thing that catches all three. Each rule below therefore
 * declares the extensions it owns, and the dark-theme rules deliberately omit
 * `.ts` so they never double-report against the ESLint selectors in
 * `eslint.config.base.mjs`.
 *
 * Wired into `apps/web`'s `lint` script so it runs in CI via the root
 * `pnpm lint` → `pnpm -r run lint` chain.
 *
 * Escape hatch: put `constraints-guard-allow-next-line` in a comment on the
 * preceding line. Use it sparingly and say why — this exists so a comment that
 * legitimately *names* a banned pattern (documenting why it's banned) doesn't
 * make the file uneditable.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  COLOR_FUNCTION,
  COLOR_LITERAL_ALLOW,
  COLOR_OPACITY_MODIFIER,
  COLOR_OPACITY_MODIFIER_ALLOW,
  HEX_COLOR,
  NAMED_COLOR_CLASS,
  TAILWIND_PALETTE,
} from '../../../eslint.color-patterns.mjs';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const ALLOW_MARKER = 'constraints-guard-allow-next-line';

/**
 * Shared colour hint. Named here rather than repeated four times so the four
 * rules cannot drift apart in what they tell you to do about a violation.
 */
const COLOR_HINT =
  '  Use the semantic tokens (ANGULAR_STYLE_GUIDE.md §20, DESIGN.md):\n' +
  '      background  →  bg-(--surface-base) / -raised / -sunken\n' +
  '      text        →  text-(--text-primary) / -secondary / -tertiary\n' +
  '      border      →  border-(--border-default) / -strong\n' +
  '      brand       →  bg-(--accent-primary), hover:bg-(--accent-primary-hover)\n' +
  '  The token definition site (styles.css) and the Google brand mark in\n' +
  '  sign-in-form.html are allow-listed in eslint.color-patterns.mjs. For a genuine\n' +
  '  one-off, put `constraints-guard-allow-next-line` in a comment above and\n' +
  '  say why.';

/**
 * Each rule declares:
 *   id          stable name, shown in the report and asserted by the spec
 *   extensions  suffixes it owns (String.endsWith, not globs)
 *   pattern     one non-global RegExp, tested per line
 *   label       short noun phrase for the report header
 *   hint        remediation text, printed once per violating rule
 *   allow       OPTIONAL repo-relative paths exempt from THIS rule only
 *   joinNextLine  OPTIONAL; also test each line joined to the next, for a
 *               violation split across two lines
 *   maskHtmlComments  OPTIONAL; test lines with every `<!-- -->` comment
 *               blanked, so a rule about rendered copy ignores comments
 *
 * `allow` is per-rule rather than per-file on purpose: `styles.css` is exempt
 * from the colour rules because it is the token definition site, but it is still
 * fully covered by the two dark-theme rules. A file-level skip would silently
 * drop those.
 */
const RULES = [
  {
    id: 'logical-properties',
    // AECI-153 — RTL safety. We launch en-US (LTR) only, but the "i18n from day
    // one" constraint means the app must stay RTL-ready: physical utilities
    // (`ml-*`, `mr-*`, `pl-*`, `pr-*`, `text-left`, `text-right`) render
    // incorrectly under an RTL locale, where the logical equivalents (`ms-*`,
    // `me-*`, `ps-*`, `pe-*`, `text-start`, `text-end`) flip correctly.
    //
    // Boundary-anchored so variant-prefixed utilities (`sm:mr-2`, `focus:ml-1`,
    // `hover:text-right`) match, while axis utilities (`mx-`/`px-`/`my-`/`py-`),
    // `text-center`, arbitrary values (`text-(--text-secondary)`), and
    // substrings inside unrelated words/vars (`transform`, `--text-primary`,
    // `(--border-...)`) do NOT.
    //
    // Positional `left-*`/`right-*` (inset) utilities are intentionally NOT
    // enforced — they have legitimate non-directional uses and were converted by
    // hand in the AECI-153 sweep. This rule enforces exactly the AC's token set.
    //
    // `.ts` is in scope here (unlike the dark-theme rules below) because ESLint
    // has no equivalent check for these — there is no `no-restricted-syntax`
    // selector for them in `eslint.config.base.mjs`.
    extensions: ['.ts', '.html'],
    pattern: /(^|[\s:"'`])(ml|mr|pl|pr)-|(^|[\s:"'`])text-(left|right)\b/,
    label: 'physical direction utility',
    hint:
      '  Use RTL-safe logical properties instead (AECI-153):\n' +
      '      ml-* / mr-*         →  ms-* / me-*\n' +
      '      pl-* / pr-*         →  ps-* / pe-*\n' +
      '      text-left / -right  →  text-start / text-end\n' +
      '  (mx-*/px-*/my-*/py-* and text-center are axis/neutral — leave them.)',
  },
  {
    id: 'no-dark-variant',
    // AECI-226 / AECI-549 — light only for Stage 1. Same boundary anchoring as
    // the ESLint selector in `eslint.config.base.mjs`: the leading class allows
    // a stacked variant colon (`md:dark:bg-x`), and the trailing `[a-z[(-]`
    // requires a real utility to follow, so prose ("light and dark: themes")
    // does not match. `.ts` is omitted — ESLint already owns it.
    extensions: ['.html', '.css'],
    pattern: /(^|[\s:"'`])dark:[a-z[(-]/,
    label: '`dark:` Tailwind variant',
    hint:
      '  Stage 1 ships a single light theme (AECI-226) — no `dark:` variants.\n' +
      '  Dark returns with the Stage 2 vendor portal as a semantic-token block,\n' +
      '  not as scattered utilities. See AGENTS.md "Light only (Stage 1)".',
  },
  {
    id: 'no-dark-theme-css',
    // The CSS-side re-introduction vectors for a second theme: the `.theme-dark`
    // block itself, the Tailwind v4 `@custom-variant dark` re-declaration, a
    // system-preference media query, and `[data-theme=…]` attribute switching.
    extensions: ['.css', '.html'],
    pattern:
      /\.theme-dark\b|@custom-variant\s+dark\b|prefers-color-scheme\s*:\s*dark|\[data-theme[~^|$*]?=/,
    label: 'dark-theme selector / media query',
    hint:
      '  Stage 1 has one theme and no system-preference detection (AECI-226).\n' +
      '  No `.theme-dark` block, no `@custom-variant dark`, no\n' +
      '  `prefers-color-scheme: dark`, no `[data-theme]` switching.\n' +
      '  See AGENTS.md "Light only (Stage 1)".',
  },
  {
    id: 'no-hex-color',
    // AECI-597 — ANGULAR_STYLE_GUIDE.md §20. `.ts` is omitted: ESLint owns it
    // via NO_COLOR_LITERALS in `eslint.config.base.mjs`, and omitting it here is
    // also what keeps the two JSDoc blocks that document a token's hex legal —
    // comments are not AST nodes, so ESLint never sees them, but this scanner
    // would. Pattern rationale (why `#RGBA` is excluded, which false-positive
    // class each guard defeats) lives in `eslint.color-patterns.mjs`.
    extensions: ['.html', '.css'],
    pattern: new RegExp(HEX_COLOR),
    label: 'hex color literal',
    allow: COLOR_LITERAL_ALLOW.hex,
    hint: COLOR_HINT,
  },
  {
    id: 'no-color-function',
    // Pure-black `rgb(0 0 0 / a)` is carved out in the pattern itself, because
    // DESIGN.md §Shadows specifies it as the canonical dialog shadow and two
    // templates ship it inside Tailwind arbitrary values.
    extensions: ['.html', '.css'],
    pattern: new RegExp(COLOR_FUNCTION),
    label: 'rgb() / hsl() / oklch() color',
    allow: COLOR_LITERAL_ALLOW.colorFunction,
    hint: COLOR_HINT,
  },
  {
    id: 'no-tailwind-palette',
    // Zero occurrences when this landed — a pure regression guard. The app uses
    // the paren-shortcut token form in ~4,850 places instead.
    extensions: ['.html', '.css'],
    pattern: new RegExp(TAILWIND_PALETTE),
    label: 'raw Tailwind palette class',
    hint: COLOR_HINT,
  },
  {
    id: 'no-named-color-class',
    // `bg-transparent` / `border-transparent` are NOT banned — they are keywords
    // with no token equivalent. `white`/`black` are: --surface-base is white.
    extensions: ['.html', '.css'],
    pattern: new RegExp(NAMED_COLOR_CLASS),
    label: '`white` / `black` color class',
    hint: COLOR_HINT,
  },
  {
    id: 'no-color-opacity-modifier',
    // AECI-1747 (redesign clash 6). `text-(--surface-base)/70` mints an alpha
    // that no contrast figure covers and blends it in OKLab. Every alpha is a
    // named token in styles.css. `.ts` is ESLint's, as with the other colour rules.
    extensions: ['.html', '.css'],
    pattern: new RegExp(COLOR_OPACITY_MODIFIER),
    label: 'colour opacity modifier (`/NN` on a colour utility)',
    allow: COLOR_OPACITY_MODIFIER_ALLOW,
    hint:
      '  An opacity modifier on a colour utility is an unmeasured alpha. Use a\n' +
      '  named alpha token from styles.css (e.g. bg-(--surface-on-brand-wash),\n' +
      '  border-(--border-on-brand-strong)), or add a measured one there.\n' +
      '  Vendor portal and admin files are listed in COLOR_OPACITY_MODIFIER_ALLOW\n' +
      '  in eslint.color-patterns.mjs until AECI-1813 clears them (ruling R2).',
  },
  {
    id: 'no-smooth-scroll',
    // AECI-1752 — smooth scrolling is scoped to in-page section links through ONE
    // mechanism with ONE switch (clash 38 of ADR 0059). Any other way to turn it
    // on is a second mechanism. The pattern's alternatives, in order:
    //   1. a smooth `scroll-behavior` set by CSS, by `scrollBehavior =` or `:`,
    //      or by `style.setProperty('scroll-behavior', …)`;
    //   2. a `behavior` key, bare or quoted, whose value is smooth (a scroll
    //      option on `scrollTo` / `scrollIntoView` / `scrollBy`);
    //   3. a `[style.scroll-behavior]` or `[style.scrollBehavior]` binding, any value;
    //   4. the Tailwind `scroll-smooth` utility, including `[class.scroll-smooth]`;
    //   5. the switch class itself, `aeci-smooth-scroll`, anywhere but the three
    //      allow-listed files (the CSS rule, the service, and `index.html`, where
    //      the switch is documented and flipped).
    // `joinNextLine` also tests each line joined to the next, so a `behavior`
    // value split across two lines is caught. `.ts` is in scope because ESLint
    // has no equivalent selector. The scanner reads comments too, so describe
    // the banned forms in prose.
    extensions: ['.ts', '.html', '.css'],
    pattern:
      /scroll-?[Bb]ehavior['"`]?\s*[:=,]\s*['"`]?smooth|['"`]?\bbehavior['"`]?\s*:\s*['"`]smooth|\[style\.scroll-?[Bb]ehavior\]|(^|[\s:"'`.])scroll-smooth\b|aeci-smooth-scroll/,
    joinNextLine: true,
    label: 'smooth scrolling outside InPageSmoothScroll',
    allow: [
      'apps/web/src/styles.css',
      'apps/web/src/app/core/in-page-smooth-scroll.ts',
      'apps/web/src/index.html',
    ],
    hint:
      '  Smooth scrolling has one mechanism and one switch (AECI-1752):\n' +
      '      opt a plain in-page <a href="{path}#id"> in with `data-smooth-scroll`;\n' +
      '      `InPageSmoothScroll` (app/core/in-page-smooth-scroll.ts) does the rest.\n' +
      "  Programmatic scrolls pass `behavior: 'instant'`. The switch back to a\n" +
      '  global smooth scroll is a class on <html> in src/index.html.\n' +
      '  See ANGULAR_STYLE_GUIDE.md "Smooth scrolling is scoped to in-page section links".',
  },
  {
    id: 'no-em-dash',
    // AECI-1915. The brand voice bans the em dash in copy (PRODUCT.md /
    // DESIGN.md). ESLint's NO_EM_DASH_IN_COPY owns `.ts` literals, including
    // inline templates. This is the `.html` half. HTML comments are masked,
    // the same way the ESLint rule never sees a `.ts` comment.
    extensions: ['.html'],
    pattern: /\u2014/,
    maskHtmlComments: true,
    label: 'em dash in template copy',
    hint:
      '  No em dashes in copy (PRODUCT.md / DESIGN.md, AECI-1915). Use a comma,\n' +
      '  colon, period or parentheses, or split the sentence. An em dash inside\n' +
      '  an HTML comment is fine.',
  },
];

/**
 * Rules that read a whole opening tag, which often spans several lines, so the
 * per-line scanner above cannot see them. Each declares the tag it reads and a
 * `check` that returns true when the tag is fine. A tag inside an HTML comment
 * or on a comment line (`*`, `//`) is skipped, so prose may name the tag.
 */
const TAG_RULES = [
  {
    id: 'form-declares-method',
    // AECI-1919. A form with no `method` and no `action` is a GET to the page
    // itself. Before hydration a press or Enter on it reloads the page with
    // every named field in the address (`?ng.form9.submitter_email=…`), and the
    // edge log and PostHog keep that address. `method="dialog"` makes the
    // native submit do nothing outside a `<dialog>`, needs no script, so CSP
    // and the cached HTML are untouched, and still fires the `submit` event the
    // component handles after hydration. Only two shapes pass, read from the
    // static attributes themselves: `method="dialog"`, or `method="get"` with
    // `action="/search"`. A GET anywhere else is the leak, and `post` or an
    // empty or bound method is not inert either. Spec files are out of scope:
    // their templates never render on the site.
    extensions: ['.ts', '.html'],
    exclude: ['.spec.ts'],
    tag: 'form',
    check: (tag) => {
      const attrs = readAttributes(tag);
      const method = attrs.get('method')?.toLowerCase();
      if (method === 'dialog') return true;
      return method === 'get' && attrs.get('action') === '/search';
    },
    label: '<form> that is not method="dialog" or a /search GET',
    hint:
      '  Every <form> takes one of two shapes (AECI-1919, DESIGN.md "Forms are\n' +
      '  inert before hydration"):\n' +
      '      a form the component submits  →  method="dialog"\n' +
      '      a no-JS GET form (search)     →  method="get" action="/search"\n' +
      '  Anything else lets a press before hydration GET the page with every\n' +
      '  answer in the address.',
  },
];

/**
 * The static attributes of one opening tag, name to value, honouring quotes so a
 * `method=` inside another attribute's value is never read as the attribute. A
 * bound attribute (`[attr.method]`) keeps its bracketed name, so it never counts.
 */
function readAttributes(tag) {
  const attrs = new Map();
  const body = tag.replace(/^<[\w-]+/, '').replace(/\/?>$/, '');
  const re = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  for (const m of body.matchAll(re)) {
    if (!attrs.has(m[1])) attrs.set(m[1], m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

const ALL_EXTENSIONS = [...new Set([...RULES, ...TAG_RULES].flatMap((r) => r.extensions))];

/** Recursively collect every file under a directory with a scanned extension. */
function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (ALL_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Does `rule` apply to `repoRelativePath`? Extension match, minus the rule's own
 * `allow` list. Paths are normalized to forward slashes so the allow entries can
 * be written the way they appear in the docs regardless of platform.
 */
function ruleApplies(rule, repoRelativePath) {
  if (!rule.extensions.some((ext) => repoRelativePath.endsWith(ext))) return false;
  if ((rule.exclude ?? []).some((suffix) => repoRelativePath.endsWith(suffix))) return false;
  const normalized = repoRelativePath.split(sep).join('/');
  return !(rule.allow ?? []).includes(normalized);
}

const blank = (text) => text.replace(/[^\n]/g, ' ');

/** Blank out HTML comments only, keeping every newline and offset. */
function maskHtmlComments(contents) {
  return contents.replace(/<!--[\s\S]*?-->/g, blank);
}

/**
 * Blank out HTML comments and comment lines (`*`, `//`, `/*`), keeping every
 * newline and offset, so a tag named in prose is never read as a real tag.
 */
function maskComments(contents) {
  return maskHtmlComments(contents).replace(/^[ \t]*(\*|\/\/|\/\*).*$/gm, blank);
}

/** Index just past the `>` that closes the tag starting at `start`, honouring quotes. */
function tagEnd(contents, start) {
  let quote = null;
  for (let i = start; i < contents.length; i++) {
    const ch = contents[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
  }
  return contents.length;
}

/** Every opening `<tag` that fails `rule.check`, reported on the line it opens. */
function scanTags(rule, repoRelativePath, contents, lines) {
  const found = [];
  const opening = new RegExp(`<${rule.tag}(?=[\\s>])`, 'g');
  for (const match of maskComments(contents).matchAll(opening)) {
    const lineIndex = contents.slice(0, match.index).split('\n').length - 1;
    if (lineIndex > 0 && lines[lineIndex - 1].includes(ALLOW_MARKER)) continue;
    if (rule.check(contents.slice(match.index, tagEnd(contents, match.index)))) continue;
    found.push({
      ruleId: rule.id,
      file: repoRelativePath,
      line: lineIndex + 1,
      text: lines[lineIndex].trim(),
    });
  }
  return found;
}

/**
 * Scan one file's contents. Exported for the spec — `scanFile` is pure, so the
 * tests exercise the same matching the CLI does instead of a copy of it.
 */
export function scanFile(repoRelativePath, contents) {
  const applicable = RULES.filter((rule) => ruleApplies(rule, repoRelativePath));
  const tagRules = TAG_RULES.filter((rule) => ruleApplies(rule, repoRelativePath));
  if (applicable.length === 0 && tagRules.length === 0) return [];

  const lines = contents.split('\n');
  const maskedLines = applicable.some((rule) => rule.maskHtmlComments)
    ? maskHtmlComments(contents).split('\n')
    : lines;
  const found = [];
  for (const rule of tagRules) found.push(...scanTags(rule, repoRelativePath, contents, lines));
  lines.forEach((line, i) => {
    if (i > 0 && lines[i - 1].includes(ALLOW_MARKER)) return;
    const next = lines[i + 1];
    for (const rule of applicable) {
      if (rule.maskHtmlComments) {
        if (rule.pattern.test(maskedLines[i])) {
          found.push({ ruleId: rule.id, file: repoRelativePath, line: i + 1, text: line.trim() });
        }
        continue;
      }
      if (rule.pattern.test(line)) {
        found.push({ ruleId: rule.id, file: repoRelativePath, line: i + 1, text: line.trim() });
        continue;
      }
      // A violation split across this line and the next. Reported once, here,
      // and only when the next line does not already match on its own.
      if (!rule.joinNextLine || next === undefined || rule.pattern.test(next)) continue;
      if (lines[i].includes(ALLOW_MARKER)) continue;
      if (!rule.pattern.test(`${line.trimEnd()} ${next.trim()}`)) continue;
      found.push({ ruleId: rule.id, file: repoRelativePath, line: i + 1, text: line.trim() });
    }
  });
  return found;
}

function main() {
  const violationsByRule = new Map();
  for (const file of collectFiles(SRC_DIR)) {
    for (const hit of scanFile(relative(REPO_ROOT, file), readFileSync(file, 'utf8'))) {
      if (!violationsByRule.has(hit.ruleId)) violationsByRule.set(hit.ruleId, []);
      violationsByRule.get(hit.ruleId).push(hit);
    }
  }

  if (violationsByRule.size > 0) {
    const total = [...violationsByRule.values()].reduce((n, v) => n + v.length, 0);
    console.error(
      `\n✖ check-source-constraints: ${total} violation${total === 1 ? '' : 's'} in apps/web/src.\n`,
    );
    for (const rule of [...RULES, ...TAG_RULES]) {
      const hits = violationsByRule.get(rule.id);
      if (!hits) continue;
      console.error(`  [${rule.id}] ${hits.length} × ${rule.label}:`);
      for (const v of hits) {
        console.error(`    ${v.file}:${v.line}\n        ${v.text}`);
      }
      console.error(`\n${rule.hint}\n`);
    }
    process.exit(1);
  }

  console.log(
    `✓ check-source-constraints: ${RULES.length + TAG_RULES.length} rules clean across apps/web/src.`,
  );
}

// Run the walk only when invoked as a script. Importing the module (which the
// spec does) must not scan the tree or call process.exit.
if (isEntryPoint(import.meta.url)) {
  main();
}

export { RULES, TAG_RULES };
