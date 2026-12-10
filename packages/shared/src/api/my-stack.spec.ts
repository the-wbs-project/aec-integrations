import { describe, expect, it } from 'vitest';

import { StackProductSchema, sameStackGroupLabel } from './my-stack';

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
