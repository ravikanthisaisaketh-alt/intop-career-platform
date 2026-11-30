// Escape LIKE wildcards so a user's "%" or "_" or "\" is searched as plain text, not as a pattern.
export const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');
// "contains" pattern for ILIKE.
export const like = (v: string) => `%${escapeLike(v)}%`;
