import type { TestCase, TestResult } from '@playwright/test/reporter';
import { describe, expect, it } from 'vitest';

import { AXE_ATTACHMENT, pathOf, scanOf } from './axe-capture';
import { buildAxeSummary, scansOf } from './axe-summary-reporter';
import { buildSummary, reachedRoute } from '../e2e-a11y/summary-reporter';

// AECI-1682: the e2e suite's axe scans reach the dated record through these.
describe('scanOf', () => {
  it('keeps the path, the per-rule violations and the counts by impact', () => {
    const scan = scanOf({
      url: 'http://localhost:8788/products/revit?tab=reviews',
      violations: [
        { id: 'color-contrast', impact: 'serious', nodes: [{}, {}] },
        { id: 'region', impact: 'moderate', nodes: [{}] },
        { id: 'odd', impact: 'unknown', nodes: [] },
      ],
    });
    expect(scan).toEqual({
      url: '/products/revit?tab=reviews',
      violationsByImpact: { critical: 0, serious: 1, moderate: 1, minor: 0 },
      violations: [
        { ruleId: 'color-contrast', impact: 'serious', nodes: 2 },
        { ruleId: 'region', impact: 'moderate', nodes: 1 },
        { ruleId: 'odd', impact: null, nodes: 0 },
      ],
    });
  });

  it('records a clean scan as zero violations', () => {
    expect(scanOf({ url: 'http://localhost:8788/', violations: [] })).toEqual({
      url: '/',
      violationsByImpact: { critical: 0, serious: 0, moderate: 0, minor: 0 },
      violations: [],
    });
  });

  it('keeps an unparseable URL as it came', () => {
    expect(pathOf('about:blank')).toBe('blank');
    expect(pathOf('not a url')).toBe('not a url');
    expect(pathOf(undefined)).toBe('');
  });
});

function result(retry: number, status: TestResult['status'], body?: string): TestResult {
  return {
    retry,
    status,
    attachments: body
      ? [{ name: AXE_ATTACHMENT, contentType: 'application/json', body: Buffer.from(body) }]
      : [],
  } as unknown as TestResult;
}

function testCase(title: string, results: TestResult[]): TestCase {
  return {
    results,
    titlePath: () => ['', 'chromium', 'about.spec.ts', 'About', title],
    location: { file: '/repo/apps/web/e2e/about.spec.ts', line: 1, column: 1 },
  } as unknown as TestCase;
}

const SCAN = JSON.stringify([scanOf({ url: 'http://localhost:8788/about', violations: [] })]);

describe('buildAxeSummary', () => {
  it('lists every attempt of a test that scanned, and drops tests that did not', () => {
    const summary = buildAxeSummary(
      [
        testCase('has no violations', [result(0, 'failed', SCAN), result(1, 'passed', SCAN)]),
        testCase('renders the h1', [result(0, 'passed')]),
      ],
      'passed',
      '2/4',
      { GITHUB_SHA: 'merge123' },
      new Date('2026-12-09T00:00:00.000Z'),
    );
    expect(summary).toMatchObject({
      schemaVersion: 1,
      generatedAt: '2026-12-09T00:00:00.000Z',
      commitSha: 'merge123',
      shard: '2/4',
      status: 'passed',
    });
    expect(summary.tests).toHaveLength(1);
    expect(summary.tests[0]).toMatchObject({
      title: 'About > has no violations',
      file: 'about.spec.ts',
    });
    expect(summary.tests[0]?.attempts.map((a) => [a.retry, a.status, a.scans.length])).toEqual([
      [0, 'failed', 1],
      [1, 'passed', 1],
    ]);
  });

  it('skips a malformed attachment instead of failing the run', () => {
    expect(scansOf(result(0, 'passed', '{not json'))).toEqual([]);
  });
});

describe('nightly reached (AECI-1682)', () => {
  it('matches the committed path, ignoring a query the route does not name', () => {
    expect(reachedRoute('/account', ['/auth/login?next=%2Faccount'])).toBe(false);
    expect(reachedRoute('/account', ['/account?tab=1'])).toBe(true);
    expect(reachedRoute('/search?q=x', ['/search'])).toBe(false);
    expect(reachedRoute('/search?q=x', ['/search?q=x'])).toBe(true);
    expect(reachedRoute('/', [])).toBe(false);
  });

  function nightlyTest(results: TestResult[]): TestCase {
    return {
      results,
      annotations: [{ type: 'route', description: '/account' }],
      expectedStatus: 'passed',
      outcome: () => (results.length === 0 ? 'skipped' : 'unexpected'),
      titlePath: () => ['', 'chromium', 'surfaces.spec.ts', 'Account (/account)'],
    } as unknown as TestCase;
  }
  const navigated = (paths: string[]): TestResult =>
    ({
      retry: 0,
      status: 'failed',
      annotations: [],
      attachments: [
        {
          name: 'page-navigations',
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(paths)),
        },
      ],
    }) as unknown as TestResult;

  it('a test that failed before navigating did not reach its route', () => {
    const before = {
      retry: 0,
      status: 'failed',
      annotations: [],
      attachments: [],
    } as unknown as TestResult;
    const [row] = buildSummary([nightlyTest([before])], 'failed', {}).tests;
    expect(row).toMatchObject({ outcome: 'failed', reached: false });
  });

  it('a failed test that loaded its route reached it', () => {
    const [row] = buildSummary([nightlyTest([navigated(['/account'])])], 'failed', {}).tests;
    expect(row).toMatchObject({ outcome: 'failed', reached: true });
  });

  it('a test the run never started is not-run and not reached', () => {
    const [row] = buildSummary([nightlyTest([])], 'interrupted', {}).tests;
    expect(row).toMatchObject({ outcome: 'not-run', reached: false });
  });
});
