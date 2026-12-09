// The two pieces of text a turn record keeps: the first 80 characters of the prompt, and the
// agent's closing "Changed / Why / Check" lines (the instruction block asks for them). Both
// stay on this machine, in the record only; neither ever reaches the event log.

export const PROMPT_CHARS = 80;
const FIELD_CHARS = 500;

/** First 80 characters of the prompt, whitespace collapsed. */
export function promptSummary(prompt: unknown): string {
  if (typeof prompt !== 'string') return '';
  return [...prompt.replace(/\s+/g, ' ').trim()].slice(0, PROMPT_CHARS).join('');
}

// "Changed: …", "**Changed:** …", "- Why — …", "> Check: …" (case-insensitive)
const LINE = /^\s*(?:[-+>]\s*|\*\s+|\d+[.)]\s+)?[*_]{0,2}(changed|why|check)[*_]{0,2}\s*[:：\-–—]\s*[*_]{0,2}\s*(.*?)\s*$/i;

/**
 * The closing Changed / Why / Check lines of the agent's final message. The last occurrence
 * of each label wins (the block ends the turn). null when the message has no `Changed` line.
 */
export function parseSummary(msg: unknown): { changed: string; why: string; check: string } | null {
  if (typeof msg !== 'string' || !msg) return null;
  const found: Record<string, string> = {};
  for (const line of msg.split('\n')) {
    const m = LINE.exec(line);
    if (!m) continue;
    const v = m[2].replace(/[*_]{2}$/, '').trim();
    if (v) found[m[1].toLowerCase()] = [...v].slice(0, FIELD_CHARS).join('');
  }
  if (!found.changed) return null;
  return { changed: found.changed, why: found.why ?? '', check: found.check ?? '' };
}
