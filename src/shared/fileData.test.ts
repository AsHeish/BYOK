import { describe, expect, it } from "vitest";
import { bytesToDataUrl, dataUrlToUint8Array } from "./fileData";

describe("file data URLs", () => {
  it("round-trips files larger than one encoding chunk", () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, index) => index % 256);
    expect(dataUrlToUint8Array(bytesToDataUrl(bytes))).toEqual(bytes);
  });
});
