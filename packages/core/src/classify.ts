import { evaluatePaths } from './paths.js';
import type { Classification, Facts, Reason, Status } from './types.js';
import { EXIT_CODES } from './types.js';

/**
 * 3-status verdict. Pure and monotone:
 *   any path open    => MINTABLE
 *   else any unknown => UNKNOWN
 *   else             => CAPPED   (every path closed or n/a)
 * There is no other way to reach CAPPED.
 */
export function classify(f: Facts): Classification {
  const paths = evaluatePaths(f);
  const anyOpen = paths.some((x) => x.state === 'open');
  const anyUnknown = paths.some((x) => x.state === 'unknown');
  const status: Status = anyOpen ? 'MINTABLE' : anyUnknown ? 'UNKNOWN' : 'CAPPED';
  const reasons: Reason[] = [];
  for (const x of paths) {
    if ((x.state === 'open' || x.state === 'unknown') && x.reason) {
      if (!reasons.some((r) => r.code === x.reason && r.path === x.id)) reasons.push({ code: x.reason, path: x.id, detail: x.detail });
    }
  }
  return { status, exitCode: EXIT_CODES[status], reasons, paths };
}
