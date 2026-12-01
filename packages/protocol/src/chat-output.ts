import { z } from 'zod';

export const chatOutputField = z.enum(['max_completion_tokens', 'max_tokens']);
export type ChatOutputField = z.infer<typeof chatOutputField>;
export const maxOutputTokens = z.number().int().min(1).max(65_536);
/**
 * Room for a full report, a plan or a code change. A model stops when it is done and is billed
 * for what it writes, so a high ceiling costs nothing extra; a low one silently truncates work.
 */
export const defaultMaxOutputTokens = 8192;
/** Connection checks only expect a short fixed phrase. */
export const probeMaxOutputTokens = 1024;

export function chatOutputLimit(field?: ChatOutputField, limit?: number) {
  return { [chatOutputField.parse(field ?? 'max_completion_tokens')]: maxOutputTokens.parse(limit ?? defaultMaxOutputTokens) };
}
