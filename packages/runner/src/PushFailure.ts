import type { PushFailureReason } from "@sortie/core";

const RULES: ReadonlyArray<readonly [PushFailureReason, RegExp]> = [
  ["too_large", /\b413\b|too large|exceeds .*(?:limit|size)|GH001/i],
  ["non_fast_forward", /non-fast-forward|fetch first|stale info|cannot lock ref/i],
  ["unavailable", /(?:returned error:|HTTP) (?:408|429|5\d\d)\b|internal server error|\(timeout\)/i],
  [
    "rejected",
    /\[remote rejected\]|! \[rejected\]|pre-receive hook|protected branch|(?:returned error:|HTTP) 4\d\d\b|authentication failed|could not read Username|access denied|repository .*not found/i,
  ],
  [
    "unavailable",
    /could not resolve host|couldn't connect|failed to connect|connection (?:refused|reset|timed out|was closed)|operation timed out|early EOF|hung up unexpectedly|RPC failed|empty reply|SSL_|TLS|recv failure|send failure|timed out/i,
  ],
];

/** Why git says a push failed. Specific refusals win over the transport noise that follows them. */
export const classifyPushFailure = (output: string): PushFailureReason =>
  RULES.find(([, pattern]) => pattern.test(output))?.[0] ?? "unknown";

/** Only these are worth repeating: the same push can succeed later. */
export const isTransientPushFailure = (reason: PushFailureReason): boolean => reason === "unavailable";
