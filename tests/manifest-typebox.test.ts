import { expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest.js";

test("manifest settings are a typebox 1.x object schema", () => {
  expect(Type.IsObject(manifest.settings)).toBe(true);
});

test("every manifest tool input is a typebox 1.x object or union schema", () => {
  for (const tool of manifest.tools ?? []) {
    expect({
      tool: tool.name,
      typebox1: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
    }).toEqual({ tool: tool.name, typebox1: true });
  }
});
