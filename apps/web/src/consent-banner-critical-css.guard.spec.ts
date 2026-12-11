/**
 * AECI-2005. The consent banner renders only after hydration, so `index.html` carries a
 * hidden copy of its element tree. The critical-CSS inliner then keeps the banner's rules.
 * This guard fails when the component and the copy stop carrying the same classes, and
 * when the copy could be seen, read or reached by Tab.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const here = import.meta.dirname;
const indexHtml = readFileSync(resolve(here, 'index.html'), 'utf8');
const banner = readFileSync(resolve(here, 'app/analytics/consent-banner.ts'), 'utf8');
const styles = readFileSync(resolve(here, 'styles.css'), 'utf8');
// Read as source: importing the directive pulls in Angular, which needs the JIT compiler.
const button = readFileSync(resolve(here, 'app/shared/button/button.ts'), 'utf8');

/** `buttonClass(variant)` with default size, rebuilt from the recipe's source strings. */
function buttonClass(variant: 'primary' | 'secondary'): string {
  const base = button.match(/const BUTTON_BASE =\s*'([^']+)'/)![1];
  const press = button.match(/const BUTTON_PRESS =\s*'([^']+)'/)![1];
  const fill = button.match(new RegExp(`\\n\\s*${variant}:\\s*'([^']+)'`))![1];
  const size = button.match(/default: '([^']+)'/)![1];
  return `${base} ${press} ${fill} ${size}`;
}

const sorted = (cls: string) => cls.split(/\s+/).filter(Boolean).sort().join(' ');
const classesOf = (html: string) =>
  [...html.matchAll(/\bclass="([^"]*)"/g)].map((m) => sorted(m[1]));

function placeholder(): string {
  const match = indexHtml.match(
    /<div hidden aria-hidden="true" data-critical-css-keep="consent-banner">([\s\S]*?)<\/div>\s*<\/body>/,
  );
  expect(match, 'index.html carries the consent banner placeholder').not.toBeNull();
  return match![1];
}

describe('the consent banner placeholder in index.html (AECI-2005)', () => {
  it('carries every class the live banner template carries', () => {
    const template = banner.match(/template: `([\s\S]*?)`,/)![1];
    const live = classesOf(template);
    expect(live.length, 'the live template has class attributes').toBeGreaterThan(0);
    const kept = classesOf(placeholder());
    for (const cls of live) expect(kept).toContain(cls);
  });

  it('carries the secondary and primary aecButton classes', () => {
    const kept = classesOf(placeholder());
    expect(banner).toMatch(
      /aecButton\s+variant="secondary"[\s\S]*?aecButton\s+id="consent-accept"/,
    );
    expect(kept).toContain(sorted(buttonClass('secondary')));
    expect(kept).toContain(sorted(buttonClass('primary')));
  });

  it('holds no text, no role, no id, no link target and nothing reachable by Tab', () => {
    const body = placeholder();
    expect(body.replace(/<[^>]*>/g, '').trim()).toBe('');
    expect(body).not.toMatch(/\s(?:role|id|href)=/);
    for (const button of body.match(/<button[^>]*>/g) ?? []) {
      expect(button).toContain('tabindex="-1"');
    }
  });

  // The rules keyed on `html[data-consent-reserve]` must reach the page before the full
  // stylesheet. The inliner never keeps them, so they live in the body's `<style>`.
  it('keeps the data-consent-reserve rules in index.html, not in styles.css', () => {
    const body = indexHtml.slice(indexHtml.indexOf('<body'));
    expect(body).toMatch(/<style>[\s\S]*html\[data-consent-reserve\][\s\S]*<\/style>/);
    const rules = styles.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules).not.toContain('html[data-consent-reserve]');
  });
});
