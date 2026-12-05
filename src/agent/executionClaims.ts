const UNBACKED_EXECUTION_REPLY = "I couldn't prepare the requested transaction, so nothing was executed. Please repeat the request and I'll prepare it for confirmation.";

export function hasExecutionClaim(text: string): boolean {
  return (
    /\bI(?:'ve| have)?\s+(?:successfully\s+)?(?:executed|submitted|broadcast(?:ed)?|confirmed)\b/i.test(text) ||
    /\b(?:transaction|trade|swap|order|bridge|transfer)\b.{0,60}\b(?:executed|submitted|broadcast(?:ed)?|confirmed)\b/i.test(text) ||
    /\b(?:executed|submitted|broadcast(?:ed)?|confirmed)\b.{0,60}\b(?:transaction|trade|swap|order|bridge|transfer)\b/i.test(text) ||
    /\bexecution (?:is )?complete\b/i.test(text)
  );
}

export function guardUnbackedExecutionReply(text: string): string {
  return hasExecutionClaim(text) ? UNBACKED_EXECUTION_REPLY : text;
}
