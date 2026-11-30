import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KonexaConfigSchema } from "../src/index.ts";

describe("examples/config.example.json", () => {
  it("é uma configuração válida", () => {
    const raw = JSON.parse(readFileSync(new URL("../../../examples/config.example.json", import.meta.url), "utf8")) as unknown;
    const cfg = KonexaConfigSchema.parse(raw);
    expect(Object.values(cfg.peers).map((p) => p.mode)).toEqual(["autonomous", "inbox"]);
  });
});
