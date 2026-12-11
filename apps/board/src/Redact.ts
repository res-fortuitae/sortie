/**
 * Last-line redaction for text Board publishes (notes, status, Linear activity). Board never reads tool inputs or
 * outputs, but agent summaries and session errors are free text: a credential an agent echoed must not be relayed.
 * Shapes only; this is defence in depth, not a substitute for keeping secrets out of the text in the first place.
 */
const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

export const redactSecrets = (text: string): string => {
  let out = text;
  for (const pattern of PATTERNS) out = out.replace(pattern, "[redacted]");
  // Credentials in URLs and `Bearer`/`token=` forms keep their shape so the text stays readable.
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@");
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, "$1 [redacted]");
  out = out.replace(/\b((?:api[_-]?key|access[_-]?token|secret|password|passwd|token)\s*[=:]\s*)["']?[^\s"']{8,}["']?/gi, "$1[redacted]");
  return out;
};
