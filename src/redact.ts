/**
 * Replace strings that look like secrets with [redacted] before anything is
 * stored. The patterns are the well-known token shapes secret scanners look
 * for, values assigned to names like apiKey or password, and passwords inside
 * connection URLs.
 *
 * Code must survive this: pastwork's whole job is keeping it. So every rule
 * here matches a value, never an expression. `apiKey = process.env.API_KEY`
 * and `PASSWORD=$DB_PASSWORD` are left alone.
 */

const TOKEN_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\b[sr]k_(?:live|test)_[0-9a-zA-Z]{16,}/g, // Stripe and Paystack secret keys
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI, OpenRouter
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\b(?:re|rk)_[A-Za-z0-9]{24,}\b/g, // Resend
  /\bhf_[A-Za-z0-9]{30,}\b/g, // Hugging Face
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm
  /\bsb_secret_[A-Za-z0-9_-]{20,}/g, // Supabase secret key
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
];

const SECRET_NAME = String.raw`(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key)`;

/** apiKey = "value", "password": "value", SECRET_TOKEN='value' ... */
const ASSIGNED_SECRET = new RegExp(String.raw`(${SECRET_NAME}["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])`, "gi");

/**
 * .env lines and shell assignments, which are not quoted: DB_PASSWORD=value,
 * export STRIPE_SECRET=value. Only an UPPER_SNAKE name directly followed by
 * "=" counts, which is how those are written and code rarely is, and a value
 * starting with $ is a reference to another variable, not a secret.
 */
const ENV_SECRET = /(\b[A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIALS?)=)([^\s"'$`][^\s"'`]{7,})/g;

/** postgres://user:password@host, redis://:password@host ... */
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)([^\s@/]{3,})(@)/gi;

/** Authorization: Bearer <token> */
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/g;

export const REDACTED = "[redacted]";

export function redact(text: string): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  return out
    .replace(ASSIGNED_SECRET, (_m, pre: string, _v: string, post: string) => pre + REDACTED + post)
    .replace(ENV_SECRET, (_m, pre: string) => pre + REDACTED)
    .replace(URL_PASSWORD, (_m, pre: string, _v: string, post: string) => pre + REDACTED + post)
    .replace(BEARER, (_m, pre: string) => pre + REDACTED);
}

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

/**
 * For what people and agents wrote, not code: also drop any long run of
 * mixed-case letters and digits that looks random, such as a key pasted in a
 * message with no recognisable shape. Hex hashes and UUIDs have no upper case,
 * so they stay, and so do camelCase names, whose letters repeat too much.
 */
export function redactProse(text: string): string {
  return redact(text).replace(/[A-Za-z0-9_-]{24,}/g, (word) =>
    /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word) && entropy(word) >= 4.3 ? REDACTED : word,
  );
}
