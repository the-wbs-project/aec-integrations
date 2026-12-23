/** AECI-2661: passages and pages that wait for a per-tier feature. Pure, plain Vitest. */
import { describe, expect, it } from 'vitest';

import { applyDocsFeatures, parseDocsNeeds } from './docs-features';

const BODY = [
  '- One.',
  '<!-- docs:if my-stack -->',
  '- Two.',
  '<!-- docs:endif -->',
  '- Three.',
].join('\n');

describe('applyDocsFeatures', () => {
  it('keeps a passage where its feature is on, without the directives', () => {
    expect(applyDocsFeatures(BODY, ['my-stack'], 'p')).toBe('- One.\n- Two.\n- Three.');
  });

  it('cuts the passage where its feature is off', () => {
    expect(applyDocsFeatures(BODY, [], 'p')).toBe('- One.\n- Three.');
  });

  it('leaves a body with no directive alone, other comments included', () => {
    expect(applyDocsFeatures('Text. <!-- note -->', [], 'p')).toBe('Text. <!-- note -->');
  });

  it.each([
    ['an unknown feature', '<!-- docs:if my-stak -->\nx\n<!-- docs:endif -->', /unknown feature/],
    ['no endif', '<!-- docs:if my-stack -->\nx', /no docs:endif/],
    ['no if', 'x\n<!-- docs:endif -->', /no docs:if/],
    ['nesting', '<!-- docs:if my-stack -->\n<!-- docs:if my-stack -->', /nests/],
    ['a directive that shares its line', 'x <!-- docs:if my-stack --> y', /malformed/],
    ['an else', '<!-- docs:if my-stack -->\n<!-- docs:else -->', /malformed/],
  ])('throws on %s, whether the feature is on or off', (_, body, error) => {
    expect(() => applyDocsFeatures(body, [], 'p')).toThrow(error);
    expect(() => applyDocsFeatures(body, ['my-stack'], 'p')).toThrow(error);
  });
});

describe('parseDocsNeeds', () => {
  it('accepts a known feature or none, and throws on anything else', () => {
    expect(parseDocsNeeds(undefined, 'p')).toBeUndefined();
    expect(parseDocsNeeds('my-stack', 'p')).toBe('my-stack');
    expect(() => parseDocsNeeds('my_stack', 'p')).toThrow(/unknown feature/);
  });
});
