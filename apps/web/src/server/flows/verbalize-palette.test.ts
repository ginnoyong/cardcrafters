/**
 * verbalize-palette tests — the actual invariant that matters: hex codes
 * NEVER survive into the verbalized output (a hex in the image prompt is
 * what taught the model to paint swatch strips), plus sensible-name spot
 * checks, short-hex parsing and consecutive-duplicate collapsing.
 */

import { describe, expect, it } from "vitest";

import { verbalizePalette, verbalizePaletteHex } from "./verbalize-palette";

describe("verbalizePaletteHex", () => {
  it("maps known hexes to sensible colour names", () => {
    expect(verbalizePaletteHex("#F4A261")).toMatch(/orange/i);
    expect(verbalizePaletteHex("#2A9D8F")).toMatch(/teal|green/i);
    expect(verbalizePaletteHex("#FFFFFF")).toMatch(/white|ivory/i);
    expect(verbalizePaletteHex("#33302a")).toMatch(/charcoal|black|grey/i);
  });

  it("accepts the short-hex form and is case-insensitive", () => {
    expect(verbalizePaletteHex("#fff")).toMatch(/white|ivory/i);
    // Short form expands to the same colour as its long form.
    expect(verbalizePaletteHex("#2A9")).toBe(verbalizePaletteHex("#22AA99"));
    expect(verbalizePaletteHex("ff5a5f")).toBe(verbalizePaletteHex("#FF5A5F"));
  });

  it("returns the empty string for unparseable input (never echoes hex)", () => {
    expect(verbalizePaletteHex("")).toBe("");
    expect(verbalizePaletteHex("not-a-hex")).toBe("");
    expect(verbalizePaletteHex("#12345")).toBe("");
    expect(verbalizePaletteHex("#1234567")).toBe("");
    expect(verbalizePaletteHex("#gggggg")).toBe("");
  });
});

describe("verbalizePalette", () => {
  it("maps + joins the palette with ', '", () => {
    expect(verbalizePalette(["#ff5a5f", "#ffd166"])).toBe("terracotta orange, golden yellow");
  });

  it("collapses CONSECUTIVE duplicates of the same spoken colour", () => {
    // Same colour reached via hex case variants still collapses.
    expect(verbalizePalette(["#ff5a5f", "#ff5a5f", "#FF5A5F", "#ffd166"])).toBe(
      "terracotta orange, golden yellow",
    );
    // Non-adjacent repeats survive (they read as deliberate re-emphasis).
    expect(verbalizePalette(["#ff5a5f", "#ffd166", "#ff5a5f"])).toBe(
      "terracotta orange, golden yellow, terracotta orange",
    );
  });

  it("THE invariant: no hex characters ever reach the output", () => {
    const inputs = [
      ["#ff5a5f", "#ffd166", "#2A9D8F", "#33302a"],
      ["#F4A261"],
      ["#fff", "#000"],
      ["not-a-hex", "#12345", ""], // unparseable entries are dropped entirely
    ];
    for (const palette of inputs) {
      const out = verbalizePalette(palette);
      expect(out).not.toMatch(/#[0-9a-f]{3,6}/i);
      expect(out).not.toMatch(/[0-9a-f]{6}/i);
    }
    for (const hex of ["#ff5a5f", "#FFFFFF", "#2A9D8F", "#33302a", "#fff"]) {
      expect(verbalizePaletteHex(hex)).not.toMatch(/#[0-9a-f]/i);
    }
  });
});
