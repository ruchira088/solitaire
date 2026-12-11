import { describe, expect, it } from "vitest";
import { Game } from "./game";
import { nearestWinnable, REWIND_NODES, RewindCheck, RewindResponse } from "./rewind";
import { Outcome, solve } from "./solver";
import type { RewindRequest } from "./rewind";

/** A history whose last `dead` positions can't be won and the rest can. */
const boundary = (dead: number) => (undos: number): Outcome => (undos > dead ? "solved" : "unwinnable");

describe("nearestWinnable", () => {
  it("finds the first winnable position going back", () => {
    for (let dead = 0; dead < 40; dead++) expect(nearestWinnable(40, boundary(dead))).toBe(dead + 1);
  });

  it("is null when nothing in reach can be won", () => {
    expect(nearestWinnable(40, boundary(40))).toBeNull();
    expect(nearestWinnable(0, boundary(0))).toBeNull();
  });

  it("takes a logarithmic number of probes", () => {
    let probes = 0;
    nearestWinnable(200, (u) => (probes++, boundary(137)(u)));
    expect(probes).toBeLessThanOrEqual(8);
  });

  it("only ever names a position it probed as solved, whatever unknown hides", () => {
    // Unknown at 3..10 hides the true boundary (3): the answer moves further back, but
    // stays a proved win.
    const probe = (u: number): Outcome => (u < 3 ? "unwinnable" : u <= 10 ? "unknown" : "solved");
    const seen = new Map<number, Outcome>();
    const answer = nearestWinnable(40, (u) => {
      seen.set(u, probe(u));
      return probe(u);
    });
    expect(answer).not.toBeNull();
    expect(seen.get(answer!)).toBe("solved");
  });

  it("agrees with the real solver on a real history", () => {
    // Play a deal's own winning line, then a few moves of nonsense: every position on
    // the line is winnable, so the nearest is never further back than the line.
    const game = new Game(1, 33);
    const start = game.serialize();
    const line = solve(start, { maxNodes: REWIND_NODES });
    expect(line.outcome).toBe("solved");
    for (let i = 0; i < 10; i++) game.drawFromStock();
    const past = game.pastPositions();
    expect(past).toHaveLength(10);
    expect(past[9].stock).toEqual(start.stock);
    const undos = nearestWinnable(past.length, (u) => solve(past[u - 1], { maxNodes: REWIND_NODES }).outcome);
    expect(undos).not.toBeNull();
  });
});

function harness() {
  const pending: { request: RewindRequest; answer: (undos: number | null) => void; fail: () => void }[] = [];
  let version = 1;
  let answers = 0;
  const check = new RewindCheck({
    ask: (request, onAnswer, onFail) =>
      pending.push({ request, answer: (undos) => onAnswer({ undos } as RewindResponse), fail: onFail }),
    version: () => version,
    onAnswer: () => answers++,
  });
  const positions = (n: number) => new Game(1, 7).pastPositions().concat(Array(n).fill(new Game(1, 7).serialize()));
  return {
    check,
    pending,
    positions,
    setVersion: (v: number) => (version = v),
    answers: () => answers,
  };
}

describe("RewindCheck", () => {
  it("asks once per board and keeps the answer for that board only", () => {
    const h = harness();
    h.check.check(1, h.positions(3));
    h.check.check(1, h.positions(3));
    expect(h.pending).toHaveLength(1);
    expect(h.check.answer(1)).toBeUndefined();
    h.pending.shift()!.answer(2);
    expect(h.check.answer(1)).toBe(2);
    expect(h.check.answer(2)).toBeUndefined();
    expect(h.answers()).toBe(1);
  });

  it("answers null at once when there's no history to go back through", () => {
    const h = harness();
    h.check.check(1, []);
    expect(h.pending).toHaveLength(0);
    expect(h.check.answer(1)).toBeNull();
  });

  it("drops an answer about a board that has since changed", () => {
    const h = harness();
    h.check.check(1, h.positions(3));
    h.setVersion(2);
    h.pending.shift()!.answer(2);
    expect(h.check.answer(1)).toBeUndefined();
    expect(h.answers()).toBe(0);
  });

  it("queues the latest board asked mid-search, and skips it if it too has gone", () => {
    const h = harness();
    h.check.check(1, h.positions(3));
    h.setVersion(2);
    h.check.check(2, h.positions(4));
    expect(h.pending).toHaveLength(1);
    h.pending.shift()!.answer(1);
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0].request.rewind).toHaveLength(4);
    h.setVersion(3);
    h.check.check(3, h.positions(5));
    h.setVersion(4);
    h.pending.shift()!.answer(1);
    expect(h.pending).toHaveLength(0); // version 3's board is gone too
  });

  it("caches nothing when the search can't run", () => {
    const h = harness();
    h.check.check(1, h.positions(3));
    h.pending.shift()!.fail();
    expect(h.check.answer(1)).toBeUndefined();
    h.check.check(1, h.positions(3));
    expect(h.pending).toHaveLength(1);
  });
});
