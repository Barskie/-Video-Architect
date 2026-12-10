import type { SearchLinks } from "./schema";

/**
 * Builds asset search URLs deterministically from queries. LLM-written URLs
 * are frequently malformed or hallucinated, so we never trust them.
 */
export function buildSearchLinks(input: {
  stockQuery: string[];
  primarySubject: string;
  memeReference: string;
}): SearchLinks {
  const stock = clean(input.stockQuery[0] || input.primarySubject || "b-roll");
  const subject = clean(input.primarySubject || stock);
  const meme = clean(input.memeReference || `${subject} reaction`);

  return {
    youtube: `https://www.youtube.com/results?search_query=${q(`${stock} 4k`)}`,
    movieClips: `https://www.youtube.com/results?search_query=${q(`${subject} movie scene`)}`,
    tiktok: `https://www.tiktok.com/search?q=${q(meme)}`,
    giphy: `https://giphy.com/search/${slug(meme)}`,
    pexels: `https://www.pexels.com/search/videos/${encodeURIComponent(stock)}/`,
    pixabay: `https://pixabay.com/videos/search/${encodeURIComponent(stock)}/`,
  };
}

function clean(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function q(text: string): string {
  return encodeURIComponent(text).replace(/%20/g, "+");
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "reaction"
  );
}
