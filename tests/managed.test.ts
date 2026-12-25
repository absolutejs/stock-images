import { test, expect } from "bun:test";
import { SQL } from "bun";
import { randomUUID, createHash } from "node:crypto";
import {
  registerStockProvider,
  stockImageSchema,
  managedStockImages,
  stockInventory,
  postgresStockLedger,
  stockLedgerDDL,
  createProviderHttp,
  type StockLedger,
  type StockImage,
  type StockHost,
} from "../src/index.js";
import { z } from "zod";
const sha = (s: Uint8Array) => createHash("sha256").update(s).digest("hex");
function sample(u = true): StockImage {
  const provider = u ? "unsplash" : "pexels",
    site = u ? "https://unsplash.com" : "https://www.pexels.com",
    name = u ? "Unsplash" : "Pexels",
    image = "https://images." + provider + ".com/1.jpg";
  return {
    provider,
    id: "1",
    description: null,
    width: 2,
    height: 2,
    urls: { original: image, display: image, thumbnail: image },
    sourceUrl: site,
    photographer: { name: "Example", url: site },
    attribution: {
      text: "Photo by Example on " + name,
      providerName: name,
      providerUrl: site,
      required: true,
    },
    license: {
      name: u ? "Unsplash License and API Guidelines" : "Pexels License",
      url: site + (u ? "/license" : "/license/"),
    },
    usage: { hotlinkRequired: u, selectionNotificationRequired: u },
  };
}
const review = { operator: "user", reason: "verified", evidence: "ref" };
const input = {
  target: "doc",
  placement: "hero",
  revision: "1",
  image: sample(),
};
function harness(ledger: StockLedger) {
  const counts = {
    notify: 0,
    insert: 0,
    fail: false,
    deny: "",
    lost: false,
    match: true,
    key: "key",
    approval: "grant",
  };
  const providers = [true, false].map((u) => {
    const photo = sample(u);
    return registerStockProvider(
      {
        singleAttempt: true,
        apiKey: "fake",
        transport: async (url) => {
          if (url.pathname.endsWith("download")) {
            counts.notify++;
            if (counts.fail) throw Error("private");
          }
          return Response.json({});
        },
      },
      photo.provider,
      photo.provider,
      (o) => ({
        id: photo.provider,
        name: photo.provider,
        search: async () => ({
          images: [photo],
          page: 1,
          nextPage: null,
          total: 1,
        }),
        get: async () => photo,
        select: async () => {
          await o.transport!(
            new URL("https://api.unsplash.com/photos/1/download"),
            {},
          );
          return photo;
        },
      }),
    );
  });
  const tenant = randomUUID(),
    expires = Date.now() + 60000;
  const host: StockHost = {
    route: "account",
    providers,
    ledger,
    identity: async () => ({ tenant, project: "p", actor: "user" }),
    authorize: async (_, a) => a !== counts.deny,
    approve: async () => ({
      key: counts.key,
      approval: counts.approval,
      expires,
    }),
    review: async () => true,
    insert: async (_, guard) => {
      await guard();
      counts.insert++;
      if (counts.lost) throw Error("lost");
    },
    lookup: async (e) =>
      counts.insert
        ? {
            binding: counts.match ? e.binding : "wrong",
            evidence: "verified",
            revision: "2",
          }
        : null,
  };
  return { host, counts, api: managedStockImages(host) };
}
const memory = (): StockLedger => {
  let state: any;
  return {
    protected: true,
    async transaction(_, fn) {
      const r = await fn(structuredClone(state));
      if (r.next) state = structuredClone(r.next);
      return r.value;
    },
  };
};
test("legacy placements fenced, unknowns quarantined, no implicit adoption", async () => {
  const { api, counts } = harness(memory());
  await expect(api.select(input)).rejects.toThrow();
  const inv = stockInventory([
    {
      provider: "unsplash",
      id: "1",
      status: "unknown",
      placement: "hero",
      target: "doc",
      revision: "0",
    },
  ]);
  await expect(api.adopt(inv.rows, "changed", review)).rejects.toThrow();
  await api.adopt(inv.rows, inv.digest, review);
  await expect(api.select(input)).rejects.toThrow();
  expect(counts.notify).toBe(0);
  expect((await api.status()).quarantine).toBe(1);
});
test("lost notification cannot repeat without reviewed no effect and a fresh grant", async () => {
  const { host, api, counts } = harness(memory());
  await api.adopt([], stockInventory([]).digest, review);
  counts.fail = true;
  await expect(api.select(input)).rejects.toThrow("blocked");
  expect((await api.inspect("key")).started).toBe(true);
  counts.key = "other";
  counts.approval = "other";
  await expect(api.select({ ...input, revision: "new" })).rejects.toThrow();
  counts.key = "key";
  counts.approval = "grant";
  counts.fail = false;
  expect(await managedStockImages(host).select(input)).toBeNull();
  expect(counts.notify).toBe(1);
  await api.resolve("key", "no-effect", review);
  await expect(api.select(input)).rejects.toThrow();
  counts.approval = "fresh";
  counts.deny = "insert";
  await expect(api.select(input)).rejects.toThrow();
  expect(counts.insert).toBe(0);
  counts.deny = "";
  counts.lost = true;
  await expect(api.select(input)).rejects.toThrow();
  counts.match = false;
  await expect(api.lookup("key")).rejects.toThrow();
  counts.match = true;
  expect((await api.lookup("key"))?.receipt?.revision).toBe("2");
  expect(counts.notify).toBe(2);
  expect(counts.insert).toBe(1);
});
test("approved Pexels JPEG requires bounded bytes, exact digest, host validation and Blob readback", async () => {
  const { api, host, counts } = harness(memory());
  const body = Uint8Array.from([255, 216, 255, 217]);
  const v = {
    ...input,
    image: sample(false),
    copy: { bytes: 4, sha256: sha(body) },
  };
  let writes = 0,
    large = true;
  host.media = {
    singleAttempt: true,
    transport: async () =>
      new Response(large ? new Uint8Array(5) : body, {
        headers: { "content-type": "image/jpeg" },
      }),
    validate: async () => true,
    blob: {
      put: async (w) => {
        writes++;
        return { ...w, revision: 1, version: "v" };
      },
      read: async function* () {
        yield body;
      },
    },
  };
  await api.adopt([], stockInventory([]).digest, review);
  await expect(api.select(v)).rejects.toThrow();
  expect(writes).toBe(0);
  large = false;
  expect((await api.select(v))?.file?.version).toBe("v");
  expect(writes).toBe(1);
  expect(counts.insert).toBe(1);
});
test("metadata and deadline bounds, cancellation and provider obligations", async () => {
  const u = sample();
  u.attribution.required = false;
  expect(stockImageSchema.safeParse(u).success).toBe(false);
  const url = new URL("https://api.test");
  let canceled = false;
  for (const wait of [false, true]) {
    const http = createProviderHttp(
      "test",
      url.origin,
      {
        synthetic: true,
        apiKey: "test",
        timeoutMs: wait ? 5 : 1000,
        transport: async () => {
          if (wait) {
            await Bun.sleep(40);
            return Response.json({});
          }
          return new Response(
            new ReadableStream({
              pull(c) {
                c.enqueue(new Uint8Array(65536));
              },
              cancel() {
                canceled = true;
              },
            }),
          );
        },
      },
      {},
    );
    await expect(http(url, z.object({}))).rejects.toThrow();
  }
  expect(canceled).toBe(true);
});
(process.env.STOCK_TEST_DATABASE_URL ? test : test.skip)(
  "two PostgreSQL workers share one notification and one insertion",
  async () => {
    const db = new SQL(process.env.STOCK_TEST_DATABASE_URL!);
    try {
      await db.unsafe(stockLedgerDDL);
      const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      const codec = {
        async seal(ctx: string, value: string) {
          const iv = crypto.getRandomValues(new Uint8Array(12));
          return Buffer.concat([
            iv,
            new Uint8Array(
              await crypto.subtle.encrypt(
                { name: "AES-GCM", iv, additionalData: Buffer.from(ctx) },
                key,
                Buffer.from(value),
              ),
            ),
          ]).toString("base64");
        },
        async open(ctx: string, cipher: string) {
          const b = Buffer.from(cipher, "base64");
          return Buffer.from(
            await crypto.subtle.decrypt(
              {
                name: "AES-GCM",
                iv: b.subarray(0, 12),
                additionalData: Buffer.from(ctx),
              },
              key,
              b.subarray(12),
            ),
          ).toString();
        },
      };
      const { api, host, counts } = harness(postgresStockLedger(db, codec));
      await api.adopt([], stockInventory([]).digest, review);
      const other = managedStockImages({
        ...host,
        ledger: postgresStockLedger(db, codec),
      });
      await Promise.allSettled([api.select(input), other.select(input)]);
      const r = await api.lookup("key");
      expect(r?.receipt?.revision).toBe("2");
      expect(await other.select(input)).toEqual(r);
      await expect(
        api.select({ ...input, revision: "changed" }),
      ).rejects.toThrow();
      counts.key = "different";
      counts.approval = "different";
      await expect(api.select(input)).rejects.toThrow();
      expect(counts.notify).toBe(1);
      expect(counts.insert).toBe(1);
      expect(
        (await db`SELECT sealed FROM stock_placements_v1`)[0].sealed,
      ).not.toContain("Example");
    } finally {
      await db.close();
    }
  },
);
