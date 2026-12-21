import { evaluatePaths } from './paths.js';
import type { Classification, Facts, Reason, Status } from './types.js';
import { EXIT_CODES } from './types.js';

/**
 * 3-status verdict. Pure and monotone:
 *   evidence errors  => UNKNOWN (fail closed)
 *   any path open    => MINTABLE
 *   else any unknown => UNKNOWN
 *   else             => CAPPED   (every path closed or n/a)
 * There is no other way to reach CAPPED.
 */
export function classify(f: Facts): Classification {
  const paths = evaluatePaths(f);
  const errors = f.evidenceErrors ?? [];
  const anyOpen = paths.some((x) => x.state === 'open');
  const anyUnknown = paths.some((x) => x.state === 'unknown');
  // Broken evidence => fail closed: UNKNOWN regardless of what the paths say (an "open" path read from
  // tampered evidence is not trustworthy either).
  const status: Status = errors.length ? 'UNKNOWN' : anyOpen ? 'MINTABLE' : anyUnknown ? 'UNKNOWN' : 'CAPPED';
  const reasons: Reason[] = [];
  if (errors.length) reasons.push({ code: 'EVIDENCE_INCOMPLETE', path: 'P0', detail: `evidence integrity: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (+${errors.length - 3} more)` : ''}` });
  for (const x of paths) {
    if ((x.state === 'open' || x.state === 'unknown') && x.reason) {
      if (!reasons.some((r) => r.code === x.reason && r.path === x.id)) reasons.push({ code: x.reason, path: x.id, detail: x.detail });
    }
  }
  return { status, integrity: { ok: errors.length === 0, errors }, exitCode: EXIT_CODES[status], reasons, paths };
}
