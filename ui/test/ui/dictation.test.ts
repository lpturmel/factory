import { describe, expect, it } from "bun:test";
import { elapsed, encodeWav, insertDictation, isSilent, toBase64 } from "../../src/data/dictation.ts";

describe("encodeWav", () => {
  it("writes a 16 kHz mono 16-bit PCM header and clamps samples", () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 2, -2, 0.5]));
    const v = new DataView(wav.buffer);
    const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
    expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(v.getUint32(4, true)).toBe(36 + 12);
    expect([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true)]).toEqual([1, 1, 16_000, 16]);
    expect(v.getUint32(40, true)).toBe(12);
    expect([0, 1, 2, 3, 4, 5].map((i) => v.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 32767, -32768, 16383]);
  });
});

describe("toBase64", () => {
  it("matches Buffer's base64, past one chunk", () => {
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 31) % 256);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
});

describe("isSilent", () => {
  it("drops clips that are too short or too quiet", () => {
    expect(isSilent(new Float32Array(1_000).fill(0.5))).toBe(true);
    expect(isSilent(new Float32Array(16_000).fill(0.005))).toBe(true);
    expect(isSilent(new Float32Array(16_000).map((_, i) => Math.sin(i) * 0.3))).toBe(false);
  });
});

describe("insertDictation", () => {
  it("fills an empty field", () => {
    expect(insertDictation("", 0, 0, " Add a mic button. ")).toEqual({ value: "Add a mic button.", caret: 17 });
  });
  it("spaces the words from the text around them", () => {
    expect(insertDictation("Fix the board", 13, 13, "on mobile.")).toEqual({ value: "Fix the board on mobile.", caret: 24 });
    expect(insertDictation("Fix  board", 4, 4, "the")).toEqual({ value: "Fix the board", caret: 7 });
    expect(insertDictation("Fixboard", 3, 3, "the")).toEqual({ value: "Fix the board", caret: 7 });
    expect(insertDictation("Fix it.", 3, 3, "the board")).toEqual({ value: "Fix the board it.", caret: 13 });
    expect(insertDictation("Fix .", 4, 4, "it")).toEqual({ value: "Fix it.", caret: 6 });
  });
  it("capitalizes the start of the field, a line or a sentence, and nothing else", () => {
    expect(insertDictation("", 0, 0, "add a mic.").value).toBe("Add a mic.");
    expect(insertDictation("Title\n", 6, 6, "body text").value).toBe("Title\nBody text");
    expect(insertDictation("Done. ", 6, 6, "next one").value).toBe("Done. Next one");
    expect(insertDictation("Fix the", 7, 7, "board").value).toBe("Fix the board");
    expect(insertDictation("", 0, 0, "éléments").value).toBe("Éléments");
  });
  it("replaces a selection and keeps new lines", () => {
    expect(insertDictation("Title\nold words", 6, 15, "New words.")).toEqual({ value: "Title\nNew words.", caret: 16 });
  });
  it("leaves the field alone when nothing was heard", () => {
    expect(insertDictation("abc", 1, 2, "  ")).toEqual({ value: "abc", caret: 2 });
  });
});

it("elapsed", () => {
  expect([elapsed(0), elapsed(7.9), elapsed(65), elapsed(600)]).toEqual(["0:00", "0:07", "1:05", "10:00"]);
});
