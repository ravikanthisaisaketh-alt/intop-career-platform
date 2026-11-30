import { and, desc, gt, ilike, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import { opportunities, users } from '@/db/schema';
import { matchOpportunity } from '@/lib/opportunities';
import { like } from '@/lib/sql';
import { extractKeywords } from './keywords';

type User = typeof users.$inferSelect;
export type Retrieved = { op: typeof opportunities.$inferSelect; match: number };

// Choose the few listings the assistant may talk about. Bounded on purpose: at most ~90 rows are read, never the whole table.
export async function findRelevantOpportunities(message: string, user: User, limit = 6): Promise<Retrieved[]> {
  const keywords = extractKeywords(message);
  const now = new Date();
  const hits = keywords.length
    ? await db.select().from(opportunities)
        .where(or(...keywords.flatMap((k) => [
          ilike(opportunities.title, like(k)), ilike(opportunities.company, like(k)), ilike(opportunities.type, like(k)),
          ilike(opportunities.location, like(k)), ilike(opportunities.description, like(k)),
          sql`array_to_string(${opportunities.skills}, ' ') ilike ${like(k)}`,
        ])))
        .orderBy(desc(opportunities.featured), desc(opportunities.createdAt)).limit(60)
    : [];
  // Fill up with open listings so the assistant always has something real to talk about.
  const open = hits.length >= limit ? [] : await db.select().from(opportunities).where(gt(opportunities.deadline, now)).orderBy(desc(opportunities.featured), desc(opportunities.createdAt)).limit(30);

  const seen = new Set<number>();
  const scored = [...hits, ...open]
    .filter((op) => (seen.has(op.id) ? false : (seen.add(op.id), true)))
    .map((op) => {
      const haystack = `${op.title} ${op.company} ${op.type} ${op.location} ${op.skills.join(' ')} ${op.description}`.toLowerCase();
      const keywordHits = keywords.filter((k) => haystack.includes(k)).length;
      const match = matchOpportunity(op, user);
      return { op, match, score: keywordHits * 20 + match + (op.deadline > now ? 5 : -30) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return scored.map(({ op, match }) => ({ op, match }));
}
