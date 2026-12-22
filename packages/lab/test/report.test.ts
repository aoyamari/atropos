import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { renderMarkdown, summarize, type CaseResult } from '../src/bench/run.js';

const report = (ext: string) => readFileSync(new URL(`../../../bench/testnet/results.${ext}`, import.meta.url), 'utf8');
const { meta, gate, results } = JSON.parse(report('json')) as { meta: Record<string, unknown>; gate: { pass: boolean; failures: string[] }; results: CaseResult[] };
const summary = summarize(results);
const markdown = renderMarkdown(meta, gate, summary, summarize(results.filter((r) => r.id !== 'C17')), results);

it('keeps a known rejection stage even when its cause is inconclusive', () => {
  const copy = structuredClone(results);
  for (const r of copy) for (const a of r.attempts) if (!a.ok) a.verdict = 'inconclusive';
  const text = renderMarkdown(meta, gate, summary, summary, copy);
  expect(text.match(/inconclusive · stage: simulation-failed/g)).toHaveLength(2);
  expect(text.match(/inconclusive · stage: submission-rejected/g)).toHaveLength(21);
});

it('labels all attempts, distinguishing simulation, submission and ledger outcomes', () => {
  const lines = markdown.split('\n').filter((s) => s.startsWith('- attempt '));
  expect(lines).toHaveLength(54);
  expect(lines.filter((s) => s.includes('stage: simulation-failed'))).toHaveLength(2);
  expect(lines.filter((s) => s.includes('stage: submission-rejected'))).toHaveLength(21);
  expect(lines.filter((s) => s.includes('stage: on-chain-failed'))).toHaveLength(14);
  expect(lines.filter((s) => s.includes('stage: on-chain-success'))).toHaveLength(17);
  expect(markdown).toContain('abstained — mint observed');
  expect(markdown).not.toContain('caught');
  expect(markdown).toContain('10/22');
  expect(markdown).toBe(report('md'));
});

it('computes two-decimal definitive coverage from the recorded scenarios, not UNKNOWN as a detection', () => {
  expect(summary.find((s) => s.checker === 'Atropos')).toMatchObject({ definitive: 10, definitiveCoveragePct: 45.45, false_green: 0 });
});
