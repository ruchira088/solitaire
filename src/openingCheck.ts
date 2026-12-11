// What the solver knows about a deal's opening position. Asked twice over, at two
// strengths:
//   - the fast pass as soon as a deal is on the table — cheap (≤ ~200ms, on a worker)
//     and enough to rate the deal's difficulty (difficulty.ts);
//   - the deep pass only once the board goes dead and the fast pass couldn't tell, so
//     the warning can say which of two very different things happened: a winnable
//     deal was lost along the way, or it was never winnable at all.
// Only a `solved` answer with a line the rules accept earns the "could have been won"
// claim and the offer to show it; that same line is what the replay plays, so pressing
// the button costs no search.
//
// Everything here depends on nothing but the deal (seed and draw count), so one answer
// serves the whole game. The worker stays in main.ts, behind `ask`.

import type { Ask } from "./deadCheck";
import type { OpeningSearch } from "./difficulty";
import type { GameMove } from "./solver";
import type { SolveRequest } from "./solver.worker";

/** The fast pass: the dead check's budget. Settles two thirds of deals. */
export const OPENING_NODES = 200_000;
/** The deep pass: 💡's escalated budget. Seconds of work, so asked only when a dead
 *  board needs the answer. */
export const OPENING_DEEP_NODES = 2_000_000;

export interface Deal {
  seed: number;
  drawCount: number;
}

export interface OpeningVerdict extends OpeningSearch {
  /** The winning line in board terms, when solved and the rules accept it. */
  line: GameMove[] | null;
}

export interface OpeningCheckDeps {
  ask: Ask;
  /** A verdict arrived for some deal; ask `verdict` whether it is the one on screen. */
  onVerdict: () => void;
}

interface Asked {
  deal: Deal;
  deep: boolean;
}

const same = (a: Deal, b: Deal): boolean => a.seed === b.seed && a.drawCount === b.drawCount;

export class OpeningCheck {
  private known: { deal: Deal; verdict: OpeningVerdict } | null = null;
  private asking: Asked | null = null;
  /** Asked for while another search was in flight; only the latest is kept. */
  private queued: (Asked & { state: SolveRequest["state"] }) | null = null;

  constructor(private deps: OpeningCheckDeps) {}

  /** What is known about this deal's opening, or null if nothing (yet). */
  verdict(deal: Deal): OpeningVerdict | null {
    return this.known && same(this.known.deal, deal) ? this.known.verdict : null;
  }

  /** Whether `deep` would search further than what's known: only past a fast-pass
   *  shrug. Answers already in hand, or a deep search already done, are final. */
  wouldDeepen(deal: Deal): boolean {
    const v = this.verdict(deal);
    return !v || (v.outcome === "unknown" && !v.deep);
  }

  /** Find out, unless it's known or already being asked at this strength. `state` is
   *  the deal's opening position, under the rules the solver models. */
  check(deal: Deal, state: SolveRequest["state"], deep = false): void {
    if (this.satisfied(deal, deep)) return;
    const asked = { deal: { ...deal }, deep };
    if (this.asking) {
      this.queued = { ...asked, state };
      return;
    }
    this.run(asked, state);
  }

  private satisfied(deal: Deal, deep: boolean): boolean {
    if (this.verdict(deal) && !(deep && this.wouldDeepen(deal))) return true;
    return !!this.asking && same(this.asking.deal, deal) && (this.asking.deep || !deep);
  }

  private run(asked: Asked, state: SolveRequest["state"]): void {
    this.asking = asked;
    const request: SolveRequest = {
      state,
      maxNodes: asked.deep ? OPENING_DEEP_NODES : OPENING_NODES,
      wantLine: true,
    };
    this.deps.ask(
      request,
      (r) => {
        this.known = {
          deal: asked.deal,
          verdict: {
            outcome: r.outcome,
            nodes: r.nodes,
            moves: r.moves,
            deep: asked.deep,
            // `solved` without a line means the line didn't survive translation into
            // real moves: still a rating, but nothing to show and so no claim.
            line: r.outcome === "solved" ? (r.line ?? null) : null,
          },
        };
        this.next();
        this.deps.onVerdict();
      },
      // Quietly, and uncached: a search that couldn't run is not a verdict, and the
      // next ask may try again.
      () => this.next(),
    );
  }

  private next(): void {
    this.asking = null;
    const queued = this.queued;
    this.queued = null;
    if (queued && !this.satisfied(queued.deal, queued.deep)) this.run(queued, queued.state);
  }
}
