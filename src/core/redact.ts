// Keep secrets out of everything snowy prints. Two layers:
// 1. redactSettings() replaces env values and secret-looking keys before a file is shown.
// 2. Output scrubs every collected secret value from each line before it is written.

const SECRET_KEY = /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|auth/i;
const REDACTED = '<redacted>';

/** A copy of a settings object that is safe to print (same shape, same line count). */
export function redactSettings(data: any): any {
  const walk = (v: any, key: string, inEnv: boolean): any => {
    if (Array.isArray(v)) return v.map((x) => walk(x, '', inEnv));
    if (v && typeof v === 'object') {
      const o: any = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x, k, inEnv || k === 'env');
      return o;
    }
    if (typeof v === 'string' && (inEnv || SECRET_KEY.test(key))) return REDACTED;
    return v;
  };
  return walk(data, '', false);
}

/** Values worth scrubbing from output: every string inside any `env` block. */
export function collectSecrets(data: any, into: Set<string> = new Set()): Set<string> {
  const walk = (v: any, inEnv: boolean, key: string): void => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, inEnv, ''));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, inEnv || k === 'env', k);
    else if (typeof v === 'string' && (inEnv || SECRET_KEY.test(key)) && v.length >= 4) into.add(v);
  };
  walk(data, false, '');
  return into;
}

export type Output = {
  out: (s: string) => void;
  /** unscrubbed stdout, only for `snowy env --reveal` */
  raw: (s: string) => void;
  err: (s: string) => void;
  secrets: Set<string>;
};

export function makeOutput(write: (s: string) => void, writeErr: (s: string) => void): Output {
  const secrets = new Set<string>();
  const scrub = (s: string): string => {
    let r = s;
    for (const v of secrets) if (r.includes(v)) r = r.split(v).join(REDACTED);
    return r;
  };
  return {
    secrets,
    raw: (s) => write(s),
    out: (s) => write(scrub(s) + '\n'),
    err: (s) => writeErr(scrub(s) + '\n'),
  };
}

/** First diagnostic line from a failed command, before output scrubbing. */
export const commandErrorLine = (e: any): string => String(e?.stderr || e?.message || e).trim().split('\n')[0];

/** A usage error: the message, a pointer to --help, exit code 2. */
export function usage(o: Output, msg: string): number {
  o.err(`snowy: ${msg}`);
  o.err('Run `snowy --help` for usage.');
  return 2;
}
