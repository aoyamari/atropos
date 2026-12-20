import { xdr } from '@stellar/stellar-sdk';

/**
 * Hand-assembled Soroban "custom account" contracts (no Rust toolchain):
 * a module exporting only `__check_auth(payload, signatures, contexts) -> Val`.
 *  - permissive: returns Void (Val tag 2) => every authorization succeeds (anyone can act as this contract)
 *  - deny:       executes `unreachable`  => every authorization fails
 * Used as SAC admins in the benchmark (C06/C07) to model "contract admin that can / cannot mint".
 */
function uleb(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}
const str = (s: string) => [...uleb(s.length), ...new TextEncoder().encode(s)];
const section = (id: number, body: number[]) => [id, ...uleb(body.length), ...body];

export function checkAuthWasm(kind: 'permissive' | 'deny', protocol = 30): Uint8Array<ArrayBuffer> {
  const type = section(1, [1, 0x60, 3, 0x7e, 0x7e, 0x7e, 1, 0x7e]); // (i64,i64,i64)->i64
  const func = section(3, [1, 0]);
  const exp = section(7, [1, ...str('__check_auth'), 0x00, 0]);
  const bodyCode = kind === 'permissive' ? [0x00, 0x42, 0x02, 0x0b] /* i64.const 2 (Void); end */ : [0x00, 0x00, 0x0b] /* unreachable; end */;
  const code = section(10, [1, ...uleb(bodyCode.length), ...bodyCode]);
  const meta = xdr.ScEnvMetaEntry.scEnvMetaKindInterfaceVersion(new xdr.ScEnvMetaEntryInterfaceVersion({ protocol, preRelease: 0 })).toXdr();
  const custom = section(0, [...str('contractenvmetav0'), ...meta]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...type, ...func, ...exp, ...code, ...custom]);
}
