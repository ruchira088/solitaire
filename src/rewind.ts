// How far back would the game still have been winnable? The answer to a dead board that
// beats "undo": not advice but a number — "undo 6 moves and it can still be won" —
// which also points at the move that lost it.
//
// Winnability only ever shrinks along a game: from any earlier position the player
// could replay their own moves to reach a later one, so if a later position can be won
// so can every earlier one. The dead positions are therefore always the latest stretch
// of the undo history, and a binary search finds where that stretch starts in ~8
// solves of the 200 the history can hold, rather than one per move.
//
// Each probe is the fast pass only, and only a `solved` answer counts: `unknown` is
// treated as "not proved", so the search may settle further back than the true
// boundary, but whatever it names is a position the solver has actually won from.
//
// Pure: the search takes a probe, and `RewindCheck` takes an `ask`. The worker is in
// main.ts.

import type { GameState } from "./game";
import type { Outcome } from "./solver";

/** Per probe: the dead check's budget. Positions near a loss are cheap either way. */
export const REWIND_NODES = 200_000;

/** The fewest undos (1..n) after which `probe` proves the position winnable, assuming
 *  winnability only grows going back — or null if none of the probed ones is proved.
 *  Whatever it returns was itself probed `solved`. */
export function nearestWinnable(n: number, probe: (undos: number) => Outcome): number | null {
  let lo = 1;
  let hi = n;
  let found: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (probe(mid) === "solved") {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return found;
}

export interface RewindRequest {
  /** `Game.pastPositions()`: entry `i` is the board after `i + 1` undos. */
  rewind: GameState[];
  maxNodes: number;
}

export interface RewindResponse {
  /** How many undos reach a winnable position, or null if none could be proved. */
  undos: number | null;
}

export type RewindAsk = (
  request: RewindRequest,
  onAnswer: (r: RewindResponse) => void,
  onFail: () => void,
) => void;

export interface RewindCheckDeps {
  ask: RewindAsk;
  /** The board version now; an answer about an older one is stale. */
  version: () => number;
  /** An answer arrived for the board on screen. */
  onAnswer: () => void;
}

/** One search at a time; a board asked about mid-search is queued (the latest only),
 *  and an answer is kept only while its board is still the one on screen. */
export class RewindCheck {
  private known: { version: number; undos: number | null } | null = null;
  private asking: number | null = null;
  private queued: { version: number; positions: GameState[] } | null = null;

  constructor(private deps: RewindCheckDeps) {}

  /** Undos back to a winnable position for this board version: a number, null if it
   *  couldn't be proved, or undefined while unknown. */
  answer(version: number): number | null | undefined {
    return this.known?.version === version ? this.known.undos : undefined;
  }

  check(version: number, positions: GameState[]): void {
    if (this.answer(version) !== undefined || this.asking === version) return;
    if (positions.length === 0) {
      this.known = { version, undos: null };
      return;
    }
    if (this.asking !== null) {
      this.queued = { version, positions };
      return;
    }
    this.run(version, positions);
  }

  private run(version: number, positions: GameState[]): void {
    this.asking = version;
    this.deps.ask(
      { rewind: positions, maxNodes: REWIND_NODES },
      (r) => {
        this.next();
        if (this.deps.version() !== version) return;
        this.known = { version, undos: r.undos };
        this.deps.onAnswer();
      },
      () => this.next(),
    );
  }

  private next(): void {
    this.asking = null;
    const queued = this.queued;
    this.queued = null;
    if (queued && queued.version === this.deps.version()) this.run(queued.version, queued.positions);
  }
}
