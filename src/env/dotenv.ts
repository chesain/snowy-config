// dotenv parsing and masking for `snowy env`. Values are only ever printed through
// display(), which masks anything secret-looking; malformed lines are reported by
// number, never with their content.

export type Entry = { key: string; value: string; line: number };
export type Parsed = { entries: Entry[]; malformed: number[] };

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/;

function unescapeDouble(s: string): string {
  return s.replace(/\\([nrt"\\$])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c as 'n' | 'r' | 't'] ?? c);
}

/** Index of the closing unescaped double quote in s, or -1. */
function closingDouble(s: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') return i;
  }
  return -1;
}

function restIsComment(rest: string): boolean {
  const r = rest.trim();
  return r === '' || r.startsWith('#');
}

export function parseDotenv(text: string): Parsed {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const entries: Entry[] = [];
  const malformed: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    const m = LINE.exec(raw);
    if (!m) {
      malformed.push(i + 1);
      continue;
    }
    const [, key, rhs] = m;
    const lineNo = i + 1;
    if (rhs.startsWith('"')) {
      let body = rhs.slice(1);
      let end = closingDouble(body);
      let j = i;
      while (end < 0 && j + 1 < lines.length) {
        j++;
        body += '\n' + lines[j];
        end = closingDouble(body);
      }
      if (end < 0 || !restIsComment(body.slice(end + 1))) {
        malformed.push(lineNo);
        if (end < 0) break; // unterminated: the rest of the file is part of the bad value
        i = j;
        continue;
      }
      entries.push({ key, value: unescapeDouble(body.slice(0, end)), line: lineNo });
      i = j;
    } else if (rhs.startsWith("'")) {
      const end = rhs.indexOf("'", 1);
      if (end < 0 || !restIsComment(rhs.slice(end + 1))) {
        malformed.push(lineNo);
        continue;
      }
      entries.push({ key, value: rhs.slice(1, end), line: lineNo });
    } else {
      const hash = rhs.search(/\s#/);
      const v = (hash >= 0 ? rhs.slice(0, hash) : rhs).trim();
      entries.push({ key, value: v.startsWith('#') ? '' : v, line: lineNo });
    }
  }
  return { entries, malformed };
}

export const SECRET_KEY = /(KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|PRIVATE|AUTH|COOKIE|SESSION|SALT|SIGN|CERT|DSN)/i;
const SECRET_PREFIX = /^(sk-|sk_live_|sk_test_|rk_live_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abpr]-|AKIA|ASIA|AIza|eyJ|npm_|pypi-|-----BEGIN)/;
const SECRET_PARAM = /^(.*[_-])?(token|key|secret|password|passwd|pwd|sig|signature|auth|apikey|api_key|access_token)$/i;
const URL_RE = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i;

export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  const n = [...s].length;
  for (const c of counts.values()) {
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}

function looksRandom(v: string): boolean {
  if (v.length < 20 || /\s/.test(v)) return false; // tokens have no whitespace; phrases do
  if (/^(\/|\.{1,2}\/|~\/)/.test(v) || URL_RE.test(v) || /^[-+]?\d+(\.\d+)?$/.test(v)) return false;
  return entropy(v) >= 3.5;
}

export function mask(v: string): string {
  const n = [...v].length;
  if (n >= 16) {
    const chars = [...v];
    return `${chars.slice(0, 4).join('')}…${chars.slice(-4).join('')} (${n} chars)`;
  }
  return `•••• (${n} chars)`;
}

export type Kind = 'empty' | 'secret' | 'url' | 'plain';

export function isSecret(key: string, value: string): boolean {
  return SECRET_KEY.test(key) || SECRET_PREFIX.test(value) || looksRandom(value);
}

/** Mask the password in user:pass@ and the values of secret-named query parameters. */
function maskUrl(value: string): { text: string; masked: boolean } {
  const m = URL_RE.exec(value);
  if (!m) return { text: value, masked: false };
  const [, scheme, rest] = m;
  let masked = false;
  const slash = rest.search(/[/?#]/);
  let authority = slash >= 0 ? rest.slice(0, slash) : rest;
  let tail = slash >= 0 ? rest.slice(slash) : '';
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    const userinfo = authority.slice(0, at);
    const colon = userinfo.indexOf(':');
    if (colon >= 0) {
      authority = `${userinfo.slice(0, colon)}:••••@${authority.slice(at + 1)}`;
      masked = true;
    } else if (SECRET_PREFIX.test(userinfo) || looksRandom(userinfo) || userinfo.length >= 16) {
      // a bare token as the user name (Sentry-style DSN keys)
      authority = `••••@${authority.slice(at + 1)}`;
      masked = true;
    }
  }
  // random-looking path segments (webhook tokens and the like)
  tail = tail.replace(/^[^?#]*/, (p) =>
    p
      .split('/')
      .map((seg) => {
        const d = decodeSafe(seg);
        if (SECRET_PREFIX.test(d) || looksRandom(d) || (d.length >= 16 && entropy(d) >= 3.5 && /\d/.test(d) && /[A-Za-z]/.test(d))) {
          masked = true;
          return mask(d);
        }
        return seg;
      })
      .join('/'),
  );
  tail = tail.replace(/([?&])([^=&#]+)=([^&#]*)/g, (all, sep: string, name: string, val: string) => {
    if (!val || !SECRET_PARAM.test(decodeSafe(name))) return all;
    masked = true;
    return `${sep}${name}=${mask(decodeSafe(val))}`;
  });
  return { text: `${scheme}://${authority}${tail}`, masked };
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** What `snowy env` prints for one value. Never the full value of anything secret-looking. */
export function display(key: string, value: string): { kind: Kind; text: string } {
  if (value === '') return { kind: 'empty', text: '(empty)' };
  if (SECRET_KEY.test(key) || SECRET_PREFIX.test(value)) return { kind: 'secret', text: mask(value) };
  if (URL_RE.test(value)) {
    const u = maskUrl(value);
    return { kind: u.masked ? 'url' : 'plain', text: u.text };
  }
  if (looksRandom(value)) return { kind: 'secret', text: mask(value) };
  return { kind: 'plain', text: value.replace(/\n/g, '\\n') };
}
