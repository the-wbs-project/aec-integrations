import { describe, expect, it } from 'vitest';

import {
  StackGroupLabelSchema,
  StackProductSchema,
  sameStackGroupLabel,
  stackGroupLabelLength,
  stackGroupLabelProblem,
} from './my-stack';

describe('sameStackGroupLabel (AECI-2501)', () => {
  it('treats labels that differ only in case or outer spaces as the same name', () => {
    expect(sameStackGroupLabel('Field tools', 'field TOOLS')).toBe(true);
    expect(sameStackGroupLabel('  Field tools ', 'Field tools')).toBe(true);
  });

  it('keeps different names apart, accents included', () => {
    expect(sameStackGroupLabel('Field tools', 'Field tool')).toBe(false);
    expect(sameStackGroupLabel('Field tools', 'Field  tools')).toBe(false);
    expect(sameStackGroupLabel('Resume', 'Résumé')).toBe(false);
  });
});

describe('StackProductSchema vendor_name (AECI-2501)', () => {
  const base = { id: 'p1', name: 'Revit', slug: 'revit', logo_url: null, listed: true };

  it('accepts a vendor name, a null and an API from before the field', () => {
    expect(StackProductSchema.parse({ ...base, vendor_name: 'Autodesk' }).vendor_name).toBe(
      'Autodesk',
    );
    expect(StackProductSchema.parse({ ...base, vendor_name: null }).vendor_name).toBeNull();
    expect(StackProductSchema.parse(base).vendor_name).toBeUndefined();
  });
});

describe('StackGroupLabelSchema (AECI-2551)', () => {
  it('trims and stores the label in NFC', () => {
    const decomposed = '  Résumé ';
    expect(StackGroupLabelSchema.parse(decomposed)).toBe('Résumé');
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['​', 'invisible'],
    ['​‍﻿', 'invisible'],
    ['⁠­', 'invisible'],
    ['ㅤ', 'invisible'],
    ['́', 'invisible'],
    ['Field\ttools', 'control'],
    ['x'.repeat(41), 'too_long'],
  ])('refuses %j as %s', (raw, problem) => {
    expect(stackGroupLabelProblem(raw)).toBe(problem);
    expect(StackGroupLabelSchema.safeParse(raw).success).toBe(false);
  });

  it('accepts a visible name with an invisible character inside it', () => {
    expect(StackGroupLabelSchema.parse('Field​tools')).toBe('Field​tools');
  });

  it('counts code points, so 40 emoji fit and 41 do not', () => {
    const forty = '\u{1F3D7}'.repeat(40);
    expect(forty.length).toBe(80);
    expect(stackGroupLabelLength(forty)).toBe(40);
    expect(StackGroupLabelSchema.safeParse(forty).success).toBe(true);
    expect(stackGroupLabelProblem(`${forty}\u{1F3D7}`)).toBe('too_long');
  });
});
