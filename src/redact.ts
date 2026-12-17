/**
 * Replace strings that look like secrets with [redacted] before anything is
 * stored. The patterns are the well-known token shapes secret scanners look
 * for, plus quoted values assigned to names like apiKey or password.
 */

const TOKEN_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\b[sr]k_(?:live|test)_[0-9a-zA-Z]{16,}/g, // Stripe secret and restricted keys
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, // Anthropic, OpenAI
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\b(?:re|rk)_[A-Za-z0-9]{24,}\b/g, // Resend
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
];

/** apiKey = "value", "password": "value", SECRET_TOKEN='value' ... */
const ASSIGNED_SECRET =
  /((?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key)["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])/gi;

export const REDACTED = "[redacted]";

export function redact(text: string): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  return out.replace(ASSIGNED_SECRET, (_m, pre: string, _v: string, post: string) => pre + REDACTED + post);
}
