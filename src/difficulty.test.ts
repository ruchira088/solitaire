import { describe, expect, it } from "vitest";
import { difficultyLabel, difficultyName, difficultyStars, rateDeal } from "./difficulty";

describe("rateDeal", () => {
  it("calls a straight walk to the win easy", () => {
    expect(rateDeal({ outcome: "solved", nodes: 400, moves: 250, deep: false })).toBe("easy");
    expect(rateDeal({ outcome: "solved", nodes: 500, moves: 250, deep: false })).toBe("easy");
  });

  it("calls a fast-pass win with real backtracking medium", () => {
    expect(rateDeal({ outcome: "solved", nodes: 501, moves: 250, deep: false })).toBe("medium");
    expect(rateDeal({ outcome: "solved", nodes: 150_000, moves: 250, deep: false })).toBe("medium");
  });

  it("calls anything the fast pass couldn't settle hard", () => {
    expect(rateDeal({ outcome: "unknown", nodes: 200_000, moves: 0, deep: false })).toBe("hard");
    expect(rateDeal({ outcome: "solved", nodes: 900_000, moves: 300, deep: true })).toBe("hard");
  });

  it("doesn't rate a deal that can't be won", () => {
    expect(rateDeal({ outcome: "unwinnable", nodes: 3_000, moves: 0, deep: false })).toBeNull();
    expect(rateDeal({ outcome: "unwinnable", nodes: 900_000, moves: 0, deep: true })).toBeNull();
  });
});

describe("difficultyLabel", () => {
  it("leads with stars and names the tier", () => {
    expect(difficultyLabel("easy")).toBe("★☆☆ Easy");
    expect(difficultyLabel("medium")).toBe("★★☆ Medium");
    expect(difficultyLabel("hard")).toBe("★★★ Hard");
  });
});

describe("the stars and the name, apart", () => {
  it("are the two halves of the label", () => {
    for (const d of ["easy", "medium", "hard"] as const) {
      expect(`${difficultyStars(d)} ${difficultyName(d)}`).toBe(difficultyLabel(d));
    }
  });
});
