import { describe, expect, it } from 'vitest';

import { createCatalogTools, type CatalogToolDeps } from '../tools/index';
import {
  buildInstruction,
  CATALOG_INSTRUCTION,
  PROFILE_FIELDS,
  ADJUST_LEAD,
  FOLLOW_UP_HEADING,
  READING_LEAD,
  TOOL_GUIDE,
  WINNER_WORDS,
  type ProfileField,
} from './instruction';

/** Registered tool names. Building the tools reads no binding. */
function registeredToolNames(): string[] {
  return createCatalogTools({} as CatalogToolDeps).map((tool) => tool.name);
}

describe('the instruction and the profile field list stay in step', () => {
  it('lists every profile field, once, by id', () => {
    // Guards: plan §7a build rule 1. The profile is described from ONE list.
    for (const field of PROFILE_FIELDS) {
      const lines = CATALOG_INSTRUCTION.split('\n').filter((line) =>
        line.startsWith(`- ${field.id}: `),
      );
      expect(lines, field.id).toHaveLength(1);
    }
  });

  it('has unique field ids', () => {
    const ids = PROFILE_FIELDS.map((field) => field.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('a new field is one addition: adding it to the list puts it in the instruction', () => {
    // Guards: "A new field is one addition." No second place to edit.
    const features: ProfileField = {
      id: 'product.features',
      description: 'the features the product has',
      lookups: ['get_product'],
      use: 'data_point',
      dataPoint: 'which of the asked features it has',
      featureSource: true,
    };
    const text = buildInstruction([...PROFILE_FIELDS, features]);
    expect(text).toContain('- product.features: the features the product has.');
    expect(text).toContain('  - which of the asked features it has (product.features)');
    expect(text).toMatch(/data flows only:\nintegration\.data_objects, product\.features\./);
  });

  it('lists every data point for "best" questions, and only those', () => {
    // Guards: plan §7a "The data points available today".
    const points = PROFILE_FIELDS.filter((field) => field.use === 'data_point');
    expect(points.map((field) => field.id)).toEqual([
      'integration.partners',
      'integration.count',
      'integration.attestations',
      'integration.mechanism_kind',
      'integration.data_objects',
    ]);
    for (const field of points) {
      expect(field.dataPoint, field.id).toBeTruthy();
      expect(CATALOG_INSTRUCTION).toContain(`  - ${field.dataPoint} (${field.id})`);
    }
    for (const field of PROFILE_FIELDS.filter((f) => f.use !== 'data_point')) {
      expect(field.dataPoint, field.id).toBeUndefined();
    }
  });

  it('claim status and who maintains a record are never data points', () => {
    // Guards: "No paid plan, claim status or commercial relationship is ever a data point."
    const never = PROFILE_FIELDS.filter((field) => field.use === 'never_data_point');
    expect(never.map((field) => field.id)).toEqual(['record.claim_status', 'record.maintained_by']);
    expect(CATALOG_INSTRUCTION).toContain(
      '- record.claim_status, record.maintained_by, a paid plan, and any commercial\n' +
        '  relationship are never data points.',
    );
  });

  it('answers feature questions from data flows only', () => {
    // Guards: plan §0 item 10. "How teams use it" is never a feature source.
    const sources = PROFILE_FIELDS.filter((field) => field.featureSource);
    expect(sources.map((field) => field.id)).toEqual(['integration.data_objects']);
    expect(CATALOG_INSTRUCTION).toContain('The catalog does not record <the feature> yet.');
    expect(CATALOG_INSTRUCTION).toContain('Never read the "How teams use\nit" points for features');
  });

  it('names only registered lookups as field sources', () => {
    const registered = new Set(registeredToolNames());
    for (const field of PROFILE_FIELDS) {
      expect(field.lookups.length, field.id).toBeGreaterThan(0);
      for (const lookup of field.lookups) expect(registered.has(lookup), lookup).toBe(true);
    }
  });
});

describe('the instruction and the registered lookups stay in step', () => {
  it('has one guide line for every registered lookup, and none for any other', () => {
    // Guards: a tool added to the registry with no line in the instruction.
    expect(Object.keys(TOOL_GUIDE).sort()).toEqual(registeredToolNames().sort());
  });

  it('names every registered lookup', () => {
    for (const name of registeredToolNames()) {
      expect(CATALOG_INSTRUCTION).toContain(`- ${name}: `);
    }
  });

  it('does not name search_catalog, which is not registered (AECI-2487)', () => {
    expect(CATALOG_INSTRUCTION).not.toContain('search_catalog');
  });
});

describe('the rules the instruction carries', () => {
  it('never names a winner, by the words plan §7a lists', () => {
    for (const word of WINNER_WORDS) expect(CATALOG_INSTRUCTION).toContain(`"${word}"`);
    expect(CATALOG_INSTRUCTION).toContain(
      'Never write "best", "better", "recommended", "recommend" or "top choice"',
    );
  });

  it('restates "best" as data points and says which it used', () => {
    expect(CATALOG_INSTRUCTION).toContain('restate the question as\n  data points');
    expect(CATALOG_INSTRUCTION).toContain('Say which data points you used');
  });

  it("keeps the site's order unless the user named a data point to sort by", () => {
    expect(CATALOG_INSTRUCTION).toContain('keep the order the lookup returned');
    expect(CATALOG_INSTRUCTION).toContain(
      'Sort by a data point only when the user asked you to sort by that data point by name.',
    );
  });

  it('says the catalog has no record when the lookups return nothing', () => {
    expect(CATALOG_INSTRUCTION).toContain('"The catalog has no record of …"');
  });
});

describe('vague questions and follow-ups (AECI-2555)', () => {
  // The rule as one block, so the tests read the instruction's own words.
  const section = CATALOG_INSTRUCTION.slice(
    CATALOG_INSTRUCTION.indexOf('# Vague questions and follow-ups'),
    CATALOG_INSTRUCTION.indexOf('# How to answer'),
  );

  it('states its reading in one sentence, answers it, and offers to adjust', () => {
    expect(section).toContain('open with one sentence that states it');
    expect(section).toContain(`"${READING_LEAD} …"`);
    expect(section).toContain('Then answer that reading from the lookups.');
    expect(section).toContain(`"${ADJUST_LEAD} …, tell me and I will check that."`);
  });

  it("keeps the previous turn's subject in a follow-up unless the user changes it", () => {
    expect(section).toContain('A follow-up keeps the subject of the previous turn.');
    expect(section).toContain('unless the user names a new one');
  });

  it('prefers a category lookup to guessed product names', () => {
    expect(section).toContain('"AI providers"');
    expect(section).toContain('integrations_between_categories');
    expect(section).toContain('A few products looked up by name are not the answer.');
  });

  it('answers "how many" from the total, and says connectors are left out', () => {
    expect(section).toContain('Answer "how many" from a lookup\'s "total"');
    expect(section).toContain(
      'cover applications and hybrids unless the user asks about connectors',
    );
  });

  it("still asks when there is no reading, or the answer needs the user's own software", () => {
    expect(section).toContain('Ask first only when no reasonable reading exists');
    expect(section).toContain('depends on the\n  software the user uses');
  });

  it('keeps the settled rules: no winner words, data flows only, "no record"', () => {
    // Guards: the new section must not loosen plan §0 items 9 and 10.
    for (const word of WINNER_WORDS)
      expect(section.toLowerCase()).not.toMatch(new RegExp(`\\b${word}\\b`));
    expect(CATALOG_INSTRUCTION).toContain('Answer a feature question from data flows only');
    expect(CATALOG_INSTRUCTION).toContain('"The catalog has no record of …"');
  });
});

describe('the instruction is stable, so the prompt cache holds', () => {
  it('is the same bytes on every build', () => {
    expect(buildInstruction()).toBe(CATALOG_INSTRUCTION);
  });

  it('carries no date or time', () => {
    expect(CATALOG_INSTRUCTION).not.toMatch(/\b20\d\d-\d\d-\d\d\b|\d\d:\d\d/);
  });
});

describe('layout and follow-up questions (Chris, 2026-12-16)', () => {
  const text = buildInstruction();

  it('asks for tables when several items share two or more facts', () => {
    expect(text).toContain('# Layout');
    expect(text).toMatch(/three or more products, pairs or integrations[\s\S]*use a table/);
    expect(text).toContain('Write nothing before or between lookups');
  });

  it('ends answers with follow-up questions the catalog can answer', () => {
    expect(text).toContain(`"${FOLLOW_UP_HEADING}"`);
    expect(text).toContain('Never ask about price');
    expect(text).toMatch(/Leave the section out when you refused/);
  });
});
