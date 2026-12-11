// The opening verdict's bookkeeping, against a fake solver that answers when told to.

import { describe, expect, it } from "vitest";
import { Game } from "./game";
import { OPENING_DEEP_NODES, OPENING_NODES, OpeningCheck } from "./openingCheck";
import type { GameMove, Outcome } from "./solver";
import type { SolveRequest, SolveResponse } from "./solver.worker";

const MOVE = { from: { kind: "stock" }, fromIndex: 0, to: { kind: "waste" } } as GameMove;

function harness() {
  const pending: { request: SolveRequest; answer: (r: Partial<SolveResponse>) => void; fail: () => void }[] = [];
  let verdicts = 0;
  const check = new OpeningCheck({
    ask: (request, onAnswer, onFail) =>
      pending.push({
        request,
        answer: (r) => onAnswer({ nodes: 1, moves: 0, ...r } as SolveResponse),
        fail: onFail,
      }),
    onVerdict: () => verdicts++,
  });
  const deal = (seed: number, drawCount = 1) => ({ seed, drawCount });
  const ask = (seed: number, deep = false, drawCount: 1 | 3 = 1) =>
    check.check(deal(seed, drawCount), new Game(drawCount, seed).serialize(), deep);
  const answer = (outcome: Outcome, extra: Partial<SolveResponse> = {}) =>
    pending.shift()!.answer({ outcome, ...extra });
  return { check, pending, deal, ask, answer, verdicts: () => verdicts };
}

describe("OpeningCheck", () => {
  it("knows nothing until it has asked and been answered", () => {
    const h = harness();
    expect(h.check.verdict(h.deal(7))).toBeNull();
    h.ask(7);
    expect(h.check.verdict(h.deal(7))).toBeNull();
    expect(h.pending[0].request).toMatchObject({ wantLine: true, maxNodes: OPENING_NODES });
  });

  it("keeps a solved deal's line and its effort, for the replay and the rating", () => {
    const h = harness();
    h.ask(7);
    h.answer("solved", { line: [MOVE], nodes: 300, moves: 200 });
    expect(h.check.verdict(h.deal(7))).toEqual({
      outcome: "solved",
      line: [MOVE],
      nodes: 300,
      moves: 200,
      deep: false,
    });
    expect(h.verdicts()).toBe(1);
  });

  it("keeps solved-without-a-line as solved, but with nothing to show", () => {
    const h = harness();
    h.ask(7);
    h.answer("solved", { line: null });
    expect(h.check.verdict(h.deal(7))).toMatchObject({ outcome: "solved", line: null });
  });

  it("asks once per deal: a known or in-flight deal isn't searched again", () => {
    const h = harness();
    h.ask(7);
    h.ask(7);
    expect(h.pending).toHaveLength(1);
    h.answer("solved", { line: [MOVE] });
    h.ask(7);
    h.ask(7, true); // nothing deeper to find: it's already solved
    expect(h.pending).toHaveLength(0);
  });

  it("deepens only past a fast-pass shrug, and only when asked to", () => {
    const h = harness();
    h.ask(7);
    h.answer("unknown");
    expect(h.check.wouldDeepen(h.deal(7))).toBe(true);
    h.ask(7);
    expect(h.pending).toHaveLength(0); // the fast answer stands for a fast ask
    h.ask(7, true);
    expect(h.pending[0].request.maxNodes).toBe(OPENING_DEEP_NODES);
    h.answer("unknown");
    expect(h.check.verdict(h.deal(7))).toMatchObject({ outcome: "unknown", deep: true });
    expect(h.check.wouldDeepen(h.deal(7))).toBe(false);
    h.ask(7, true);
    expect(h.pending).toHaveLength(0); // a deep shrug is final
  });

  it("queues a deep ask behind the same deal's fast one, and drops it if that settles it", () => {
    const h = harness();
    h.ask(7);
    h.ask(7, true);
    expect(h.pending).toHaveLength(1);
    h.answer("unwinnable");
    expect(h.pending).toHaveLength(0);
    h.ask(8);
    h.ask(8, true);
    h.answer("unknown");
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0].request.maxNodes).toBe(OPENING_DEEP_NODES);
  });

  it("tells deals apart by draw count as well as seed", () => {
    const h = harness();
    h.ask(7, false, 1);
    h.answer("solved", { line: [MOVE] });
    expect(h.check.verdict(h.deal(7, 3))).toBeNull();
  });

  it("runs one search at a time, keeping only the latest deal asked meanwhile", () => {
    const h = harness();
    h.ask(7);
    h.ask(8);
    h.ask(9);
    expect(h.pending).toHaveLength(1);
    h.answer("unwinnable");
    expect(h.pending).toHaveLength(1);
    expect(h.pending[0].request.state.seed).toBe(9);
    h.answer("solved", { line: [MOVE] });
    expect(h.check.verdict(h.deal(9))?.outcome).toBe("solved");
    expect(h.check.verdict(h.deal(7))).toBeNull(); // one deal remembered: the latest
  });

  it("caches nothing when the search can't run, so the next ask tries again", () => {
    const h = harness();
    h.ask(7);
    h.pending.shift()!.fail();
    expect(h.check.verdict(h.deal(7))).toBeNull();
    expect(h.verdicts()).toBe(0);
    h.ask(7);
    expect(h.pending).toHaveLength(1);
  });
});
