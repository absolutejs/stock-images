import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  clearStockImagesHealthLog,
  createStockImagesHealthChecks,
} from "../src/health.js";
import { createProviderHttp, StockImageError } from "../src/index.js";

const check = () => {
  const [providers] = createStockImagesHealthChecks({ graceMs: 0 });
  if (!providers) throw new Error("no stock_images_providers");
  return providers.check();
};

const provider = (
  name: string,
  transport: (signal: AbortSignal) => Promise<Response>,
  timeoutMs = 1000,
) =>
  createProviderHttp(
    name,
    "https://api.test",
    {
      synthetic: true,
      apiKey: "key",
      timeoutMs,
      transport: (_url, init) => transport(init.signal as AbortSignal),
    },
    {},
  );
const call = (request: ReturnType<typeof provider>, signal?: AbortSignal) =>
  request(
    new URL("https://api.test/photos"),
    z.object({ ok: z.boolean() }),
    signal,
  );

beforeEach(clearStockImagesHealthLog);

describe("stock_images_providers", () => {
  test("each provider is judged by itself; a missing image is an answer", async () => {
    await call(provider("pexels", async () => Response.json({ ok: true })));
    await call(
      provider("pexels", async () => new Response(null, { status: 404 })),
    ).catch(() => undefined);
    const busy = provider(
      "unsplash",
      async () => new Response(null, { status: 429 }),
    );
    await call(busy).catch(() => undefined);
    expect(await check()).toMatchObject({
      message:
        "A stock image provider failed 1 time in the last 15 min: it is rate limiting or out of capacity",
      observed: { failing: ["unsplash"], successes: 2 },
      status: "warn",
    });
  });

  test("a hung provider times out, and the caller giving up doesn't count", async () => {
    const hang = provider(
      "unsplash",
      (signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
      20,
    );
    const failure = await call(hang).catch((error: unknown) => error);
    expect((failure as StockImageError).code).toBe("unavailable");
    const controller = new AbortController();
    const cancelled = call(hang, controller.signal);
    controller.abort();
    await cancelled.catch(() => undefined);
    expect(await check()).toMatchObject({
      message:
        "A stock image provider failed 1 time in the last 15 min: it doesn't answer in time",
      observed: { failures: 1 },
    });
  });

  test("a missing or refused key fails at once", async () => {
    expect(() =>
      createProviderHttp(
        "pexels",
        "https://api.test",
        { synthetic: true, apiKey: " " },
        {},
      ),
    ).toThrow("unauthorized");
    expect(await check()).toMatchObject({
      message: "A stock image provider failed: it has no API key",
      status: "fail",
    });
    clearStockImagesHealthLog();
    await call(
      provider("pexels", async () => new Response(null, { status: 401 })),
    ).catch(() => undefined);
    expect(await check()).toMatchObject({
      message: "A stock image provider failed: it refuses the API key",
      status: "fail",
    });
  });
});
