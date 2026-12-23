/** Scratch branch only: prints what the verify specs recorded as job annotations. */
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';

export default class VerifyReporter implements Reporter {
  private readonly rows = new Map<string, string[]>();
  private readonly fails: string[] = [];
  onTestEnd(test: TestCase, result: TestResult): void {
    for (const a of result.annotations ?? test.annotations) {
      if (!a.type.startsWith('v:')) continue;
      const key = a.type.slice(2);
      this.rows.set(key, [...(this.rows.get(key) ?? []), a.description ?? '']);
    }
    if (result.status !== 'passed')
      this.fails.push(
        `${test.parent.project()?.name} ${test.title}: ${result.status} ${(result.error?.message ?? '').replaceAll('\u001b', '').slice(0, 260)}`,
      );
  }
  onEnd(result: FullResult): void {
    const lines: string[] = [
      `run ${result.status} ${Math.round(result.duration / 1000)}s`,
      ...this.fails.map((f) => `FAIL ${f}`),
    ];
    // p-as-heading nodes, grouped by class string.
    const groups = new Map<string, { n: number; urls: Set<string>; texts: Set<string> }>();
    for (const raw of this.rows.get('axe') ?? []) {
      const r = JSON.parse(raw) as { u: string; c: string; t: string };
      const g = groups.get(r.c) ?? { n: 0, urls: new Set(), texts: new Set() };
      g.n++;
      g.urls.add(r.u);
      g.texts.add(r.t);
      groups.set(r.c, g);
    }
    for (const [key, values] of this.rows)
      if (key !== 'axe') for (const v of values) lines.push(`${key} ${v}`);
    for (const [c, g] of [...groups].sort((a, b) => b[1].n - a[1].n))
      lines.push(
        `AXE ${g.n}n ${g.urls.size}u |${c}| ${[...g.texts].slice(0, 3).join(' / ')} @ ${[...g.urls].slice(0, 4).join(' ')}`,
      );
    // 10 notices and 10 warnings per step, 4096 characters each.
    const chunks: string[] = [];
    let cur = '';
    for (const l of lines) {
      const line = l.replace(/\r?\n/g, ' ').slice(0, 900);
      if (cur.length + line.length > 3500) {
        chunks.push(cur);
        cur = '';
      }
      cur += line + '\n';
    }
    chunks.push(cur);
    chunks.slice(0, 19).forEach((c, i) => {
      const esc = c.replace(/%/g, '%25').replace(/\n/g, '%0A');
      console.log(
        `::${i < 10 ? 'notice' : 'warning'} title=verify ${i + 1} of ${chunks.length}::${esc}`,
      );
    });
  }
}
