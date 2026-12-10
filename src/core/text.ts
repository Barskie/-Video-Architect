const STOPWORDS = new Set(
  `a about above after again against all am an and any are as at be because been before being below between both but by
  can could did do does doing down during each few for from further had has have having he her here hers herself him
  himself his how i if in into is it its itself just let like me more most my myself no nor not now of off on once only
  or other our ours ourselves out over own really same she should so some such than that the their theirs them
  themselves then there these they this those through to too under until up very was we were what when where which
  while who whom why will with would you your yours yourself yourselves gonna get got thing things way going one also
  even ever every much many make made us im it's don't can't that's you're we're they're i'm nobody everybody
  someone anyone tell tells told say says said know knows want wants need needs actually exactly literally here's
  works work step steps what's lot lots kind sort maybe still back right well`
    .split(/\s+/)
    .filter(Boolean),
);

export function wordCount(text: string): number {
  const matches = text.trim().match(/[\p{L}\p{N}'’-]+/gu);
  return matches ? matches.length : 0;
}

/** Cheap keyword extraction: frequency of non-stopwords, ties broken by first appearance. */
export function extractKeywords(text: string, limit = 5): string[] {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}'’-]+/gu) ?? []).filter(
    (w) => w.length > 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w),
  );
  const freq = new Map<string, { count: number; first: number }>();
  words.forEach((w, i) => {
    const entry = freq.get(w);
    if (entry) entry.count += 1;
    else freq.set(w, { count: 1, first: i });
  });
  return [...freq.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .slice(0, limit)
    .map(([w]) => w);
}

/** Splits text into sentences, keeping terminal punctuation. */
export function splitSentences(text: string): string[] {
  return (
    text
      .replace(/\s+/g, " ")
      .trim()
      .match(/[^.!?…]+(?:[.!?…]+["'”’)]*|$)/g) ?? []
  )
    .map((s) => s.trim())
    .filter(Boolean);
}
