// How hard a deal is, read off how hard the solver had to work on its opening. Pure.
//
// A proxy, not a measure of people: the search's move ordering is a fair stand-in for a
// sensible player, so a deal it walks straight through is one a player can too, and a
// deal that makes it backtrack is one full of wrong turns. Measured over 300 deals each
// (fast pass only, 200k nodes):
//
//              easy   medium   hard   (proved dead: no rating)
//     Draw 1    47%     14%     39%     1%
//     Draw 3    16%     30%     46%     7%
//
// "Hard" includes deals the fast pass couldn't settle at all — a third of them, most of
// which are winnable but slow to prove. That is still an honest reading of difficulty,
// and the rating makes no claim about winnability: the dead-board warning does that.

import type { Outcome } from "./solver";

export type Difficulty = "easy" | "medium" | "hard";

/** What a search of the opening found. `deep` marks an answer that took the escalated
 *  budget, i.e. the fast pass alone couldn't. */
export interface OpeningSearch {
  outcome: Outcome;
  nodes: number;
  /** Length of the winning line, when solved. */
  moves: number;
  deep: boolean;
}

/** Nodes per move of the winning line below which a deal counts as easy: the search
 *  barely strayed off its first choice. A straight walk is ~1.5. */
export const EASY_BACKTRACK = 2;

export function rateDeal(s: OpeningSearch): Difficulty | null {
  if (s.outcome === "unwinnable") return null;
  if (s.outcome === "unknown" || s.deep) return "hard";
  return s.nodes <= EASY_BACKTRACK * s.moves ? "easy" : "medium";
}

const STARS: Record<Difficulty, string> = { easy: "★☆☆", medium: "★★☆", hard: "★★★" };
const NAMES: Record<Difficulty, string> = { easy: "Easy", medium: "Medium", hard: "Hard" };

export const difficultyStars = (d: Difficulty): string => STARS[d];
export const difficultyName = (d: Difficulty): string => NAMES[d];

/** "★★☆ Medium" — the stars carry it at a glance, the word for a screen reader. */
export function difficultyLabel(d: Difficulty): string {
  return `${STARS[d]} ${NAMES[d]}`;
}
