import { describe, expect, test } from "bun:test";
import {
  displayWidth,
  padLeftDisplay,
  padRightDisplay,
  stripAnsi,
  truncateDisplay,
} from "../src/unicode.ts";

describe("unicode display width", () => {
  test("measures ASCII, Korean Hangul, and Braille blank accurately", () => {
    expect(displayWidth("hello")).toBe(5);
    expect(displayWidth("한글")).toBe(4);
    expect(displayWidth("API 서버 이전")).toBe(3 + 1 + 4 + 1 + 4);
    expect(displayWidth("backend-api\u2800\u2800\u2800")).toBe(14);
  });

  test("strips CSI and OSC ANSI sequences", () => {
    expect(stripAnsi("\x1b[38;2;88;166;255m안녕\x1b[0m")).toBe("안녕");
    expect(stripAnsi("\x1b]7501;state=idle\x07ok")).toBe("ok");
  });

  test("truncates Korean strings without exceeding cell budget", () => {
    const out = truncateDisplay("한글·English 혼합 세션 제목", 10);
    expect(displayWidth(out)).toBeLessThanOrEqual(10);
    expect(out.endsWith("…")).toBe(true);
  });

  test("pads right and left to exact display width", () => {
    const r = padRightDisplay("데이터-파이프", 14);
    expect(displayWidth(r)).toBe(14);
    const l = padLeftDisplay("2m", 4);
    expect(l).toBe("  2m");
    expect(displayWidth(l)).toBe(4);
  });
});
