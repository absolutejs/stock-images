import { z } from "zod";
import {
  recordStockImagesProblem,
  recordStockImagesSuccess,
} from "./healthLog.js";

export const searchInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    page: z.number().int().min(1).max(1000).default(1),
    perPage: z.number().int().min(1).max(30).default(12),
    orientation: z.enum(["landscape", "portrait", "square"]).optional(),
  })
  .strict();
export type StockImageSearch = z.input<typeof searchInputSchema>;
export type StockImageRequest = z.output<typeof searchInputSchema>;
const publicHttpsUrl = z
  .string()
  .max(4096)
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" && !url.username && !url.password && !url.port
    );
  });
/** Transport/persistence schema. Descriptions remain untrusted provider metadata. */
export const stockImageSchema = z
  .strictObject({
    provider: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    description: z.string().max(4000).nullable(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    urls: z.object({
      thumbnail: publicHttpsUrl,
      display: publicHttpsUrl,
      original: publicHttpsUrl,
    }),
    sourceUrl: publicHttpsUrl,
    photographer: z.object({
      name: z.string().min(1).max(300),
      url: publicHttpsUrl,
    }),
    attribution: z.object({
      text: z.string().max(1000),
      providerName: z.string().max(100),
      providerUrl: publicHttpsUrl,
      required: z.boolean(),
    }),
    license: z.object({ name: z.string().max(300), url: publicHttpsUrl }),
    usage: z.object({
      hotlinkRequired: z.boolean(),
      selectionNotificationRequired: z.boolean(),
    }),
  })
  .refine((i) => {
    const u = i.provider === "unsplash";
    if (!u && i.provider !== "pexels") return true;
    const site = u ? "unsplash.com" : "pexels.com";
    const hosts = u ? [site] : [site, "www." + site];
    return (
      [
        i.sourceUrl,
        i.photographer.url,
        i.attribution.providerUrl,
        i.license.url,
      ].every((x) => hosts.includes(new URL(x).hostname)) &&
      Object.values(i.urls).every(
        (x) => new URL(x).hostname === "images." + site,
      ) &&
      i.attribution.required &&
      i.attribution.text ===
        "Photo by " +
          i.photographer.name +
          " on " +
          (u ? "Unsplash" : "Pexels") &&
      i.attribution.providerName === (u ? "Unsplash" : "Pexels") &&
      i.usage.hotlinkRequired === u &&
      i.usage.selectionNotificationRequired === u &&
      i.license.url ===
        (u
          ? "https://unsplash.com/license"
          : "https://www.pexels.com/license/") &&
      i.license.name ===
        (u ? "Unsplash License and API Guidelines" : "Pexels License") &&
      (u || /^[1-9][0-9]*$/.test(i.id))
    );
  });
export type StockImage = z.infer<typeof stockImageSchema>;
export interface StockImagePage {
  images: StockImage[];
  page: number;
  nextPage: number | null;
  total: number;
}
export interface StockImageProvider {
  id: string;
  name: string;
  search(
    input: StockImageSearch,
    signal?: AbortSignal,
  ): Promise<StockImagePage>;
  get(id: string, signal?: AbortSignal): Promise<StockImage>;
  /** Call on actual insertion/selection, not search or hover. Resolves fresh metadata. */
  select(
    id: string,
    signal?: AbortSignal,
    approved?: StockImage,
  ): Promise<StockImage>;
}
export type StockImageErrorCode =
  | "invalid_input"
  | "unauthorized"
  | "rate_limited"
  | "not_found"
  | "unavailable"
  | "invalid_response";
export class StockImageError extends Error {
  constructor(
    public readonly provider: string,
    public readonly code: StockImageErrorCode,
    public readonly retryAfterSeconds?: number,
  ) {
    super(`Stock image provider ${provider}: ${code}`);
    this.name = "StockImageError";
  }
}
export const parseSearch = (input: StockImageSearch): StockImageRequest => {
  const result = searchInputSchema.safeParse(input);
  if (!result.success) throw new StockImageError("search", "invalid_input");
  return result.data;
};
export const parseImageId = (
  provider: string,
  id: string,
  pattern: RegExp,
): string => {
  if (typeof id !== "string" || !pattern.test(id) || id.length > 100)
    throw new StockImageError(provider, "invalid_input");
  return id;
};
export const httpsUrl = (hosts: readonly string[]) =>
  z
    .string()
    .max(4096)
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        hosts.includes(url.hostname) &&
        !url.username &&
        !url.password &&
        !url.port
      );
    });
export interface ProviderOptions {
  synthetic?: true;
  singleAttempt?: true;
  apiKey: string;
  /** Server-side transport injection for tests or controlled egress. */
  transport?: (url: URL, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
}
const codeOf = (error: unknown): StockImageErrorCode =>
  error instanceof StockImageError ? error.code : "unavailable";

/* What each answer says about the provider, for `stock_images_providers`. A
 * missing image or a bad request is an answer about the request: the
 * provider worked. */
const HEALTH_KIND: Record<
  StockImageErrorCode,
  "busy" | "credentials" | "down" | "protocol" | "success"
> = {
  invalid_input: "success",
  invalid_response: "protocol",
  not_found: "success",
  rate_limited: "busy",
  unauthorized: "credentials",
  unavailable: "down",
};

/** Every call is recorded for `@absolutejs/stock-images/health`. */
export const createProviderHttp = (
  provider: string,
  origin: string,
  options: ProviderOptions,
  headers: Record<string, string>,
) => {
  if (!options.apiKey.trim()) {
    recordStockImagesProblem("provider", provider, "configuration");
    throw new StockImageError(provider, "unauthorized");
  }
  if (!options.transport || (!options.synthetic && !active.has(options)))
    throw new StockImageError(provider, "invalid_input");
  const timeoutMs = options.timeoutMs ?? 10000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
    throw new StockImageError(provider, "invalid_input");
  return async <T>(
    url: URL,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (url.origin !== origin || url.username || url.password)
      throw new StockImageError(provider, "invalid_input");
    if (signal?.aborted) throw new StockImageError("request", "unavailable");
    const deadline = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await singleRequest(
        url,
        { headers: { ...headers } },
        options.transport!,
        combined,
      );
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        const retry = Number(response.headers.get("retry-after"));
        throw new StockImageError(
          provider,
          response.status === 429
            ? "rate_limited"
            : response.status === 401 || response.status === 403
              ? "unauthorized"
              : response.status === 404
                ? "not_found"
                : "unavailable",
          Number.isFinite(retry) && retry > 0 ? retry : undefined,
        );
      }
      const raw = await boundedBody(response, combined, 1024 * 1024);
      const result = schema.safeParse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
      );
      combined.throwIfAborted();
      if (!result.success)
        throw new StockImageError(provider, "invalid_response");
      recordStockImagesSuccess("provider", provider);
      return result.data;
    } catch (error) {
      // The caller giving up is not the provider failing.
      if (signal?.aborted) throw new StockImageError("request", "unavailable");
      const kind = deadline.aborted ? "timeout" : HEALTH_KIND[codeOf(error)];
      if (kind === "success") recordStockImagesSuccess("provider", provider);
      else recordStockImagesProblem("provider", provider, kind);
      if (error instanceof StockImageError) throw error;
      // Never return provider bodies, request headers or transport error messages (keys may be present).
      throw new StockImageError(provider, "unavailable");
    }
  };
};

export const createStockImages = (
  providers: readonly StockImageProvider[],
  fixture: { synthetic: true },
) => {
  if (fixture?.synthetic !== true)
    throw Error("Explicit synthetic fixture required");
  const registry = new Map(
    providers.map((provider) => [provider.id, provider]),
  );
  if (registry.size !== providers.length)
    throw new Error("Duplicate stock image provider");
  const resolve = (id: string) => {
    const provider = registry.get(id);
    if (!provider) throw new StockImageError(id, "unavailable");
    return provider;
  };
  return {
    providers: providers.map(({ id, name }) => ({ id, name })),
    async search(input: StockImageSearch, signal?: AbortSignal) {
      const parsed = parseSearch(input);
      if (signal?.aborted) throw new StockImageError("request", "unavailable");
      const results = await Promise.all(
        providers.map(async (provider) => {
          try {
            return {
              provider: provider.id,
              ok: true as const,
              ...(await provider.search(parsed, signal)),
            };
          } catch (error) {
            if (signal?.aborted)
              throw new StockImageError("request", "unavailable");
            return {
              provider: provider.id,
              ok: false as const,
              code:
                error instanceof StockImageError
                  ? error.code
                  : ("unavailable" as const),
              retryAfterSeconds:
                error instanceof StockImageError
                  ? error.retryAfterSeconds
                  : undefined,
            };
          }
        }),
      );
      return { configured: providers.length > 0, results };
    },
    get: (provider: string, id: string, signal?: AbortSignal) =>
      resolve(provider).get(id, signal),
    select: (provider: string, id: string, signal?: AbortSignal) =>
      resolve(provider).select(id, signal),
  };
};

async function boundedBody(
  response: Response,
  signal: AbortSignal,
  max: number,
) {
  const reader = response.body?.getReader();
  if (!reader) throw Error();
  const parts: Uint8Array[] = [];
  let size = 0,
    done = false;
  try {
    if (Number(response.headers.get("content-length")) > max) throw Error();
    while (true) {
      const item = await deadline(reader.read(), signal);
      if (item.done) {
        done = true;
        break;
      }
      size += item.value.length;
      if (size > max || parts.length >= 8192) throw Error();
      parts.push(item.value.slice());
    }
    return Buffer.concat(parts);
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function deadline<T>(work: Promise<T>, signal: AbortSignal) {
  let stop!: () => void;
  const cancel = new Promise<never>((_, reject) => {
    stop = () => reject(Error());
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try {
    const result = await Promise.race([work, cancel]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
async function singleRequest(
  url: URL,
  init: RequestInit,
  transport: NonNullable<ProviderOptions["transport"]>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const expected = url.href;
  return deadline(
    transport(new URL(expected), {
      ...init,
      signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    }).then((response) => {
      if (
        signal.aborted ||
        response.redirected ||
        (response.url && response.url !== expected)
      ) {
        void response.body?.cancel().catch(() => {});
        throw Error();
      }
      return response;
    }),
    signal,
  );
}
type Builder = (o: ProviderOptions) => StockImageProvider;
type Gate = (url: URL) => Promise<void>;
const factories = new WeakMap<
  StockImageProvider,
  (gate: Gate) => StockImageProvider
>();
const active = new WeakSet<ProviderOptions>();
export function registerStockProvider(
  opts: ProviderOptions,
  id: string,
  name: string,
  build: Builder,
): StockImageProvider {
  const options = { ...opts };
  if (!options.apiKey.trim()) throw new StockImageError(id, "unauthorized");
  if (options.synthetic === true && options.transport) return build(options);
  if (
    options.synthetic ||
    !options.transport ||
    options.singleAttempt !== true ||
    !options.apiKey.trim()
  )
    throw new StockImageError(id, "invalid_input");
  const blocked = async (): Promise<never> => {
    throw new StockImageError(id, "unauthorized");
  };
  const facade = Object.freeze({
    id,
    name,
    get: blocked,
    search: blocked,
    select: blocked,
  });
  factories.set(facade, (gate) => {
    const guarded: ProviderOptions = {
      ...options,
      transport: async (url, init) => {
        await gate(new URL(url));
        init.signal?.throwIfAborted();
        return options.transport!(url, init);
      },
    };
    active.add(guarded);
    return build(guarded);
  });
  return facade;
}

import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "bun";
const text = z.string().regex(/^[A-Za-z0-9_.:/-]{1,180}$/);
const sha = (x: string | Uint8Array) =>
  createHash("sha256").update(x).digest("hex");
const scopeSchema = z.strictObject({
  tenant: text,
  project: text,
  actor: text,
});
export type StockScope = z.infer<typeof scopeSchema>;
const importSchema = z.strictObject({
  bytes: z
    .number()
    .int()
    .positive()
    .max(12 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const target = z.strictObject({
  target: text,
  placement: text,
  revision: text,
});
const selection = target.extend({
  image: stockImageSchema,
  copy: importSchema.optional(),
});
export type Selection = z.infer<typeof selection>;
const review = z.strictObject({
  operator: text,
  reason: z.string().trim().min(1).max(512),
  evidence: text,
});
type Review = z.infer<typeof review>;
type File = {
  key: string;
  version: string;
  revision: number;
  size: number;
  sha256: string;
};
type Step = "notify" | "import" | "insert";
type Confirmation = { revision: string; evidence: string; binding: string };
type Entry = {
  key: string;
  binding: string;
  scope: StockScope;
  input: Selection;
  route: string;
  approval: string;
  expires: number;
  attempt: string;
  stage: Step | "done";
  started?: boolean;
  request?: string;
  notification?: string;
  file?: File;
  receipt?: Confirmation;
  renew?: boolean;
};
type State = {
  inventory: string;
  legacy: string[];
  quarantined: number;
  entries: Entry[];
  grants: string[];
  audit: unknown[];
};
export type StockLedger = {
  protected: true;
  transaction<T>(
    scope: string,
    run: (state: State | undefined) => Promise<{ value: T; next?: State }>,
  ): Promise<T>;
};
function ensure(v: unknown): asserts v {
  if (!v) throw Error("Stock operation blocked");
}
export const stockLedgerDDL =
  "CREATE TABLE IF NOT EXISTS stock_placements_v1(scope text primary key, revision bigint not null, sealed text)";
export function postgresStockLedger(
  db: SQL,
  codec: {
    seal(context: string, plain: string): Promise<string>;
    open(context: string, sealed: string): Promise<string>;
  },
): StockLedger {
  return {
    protected: true,
    async transaction<T>(
      key: string,
      run: (state: State | undefined) => Promise<{ value: T; next?: State }>,
    ) {
      return (await db.begin(async (sql) => {
        await sql`INSERT INTO stock_placements_v1 VALUES (${key},0,null) ON CONFLICT DO NOTHING`;
        const [r] =
          await sql`SELECT revision,sealed FROM stock_placements_v1 WHERE scope=${key} FOR UPDATE`;
        const rev = Number(r.revision),
          ctx = "stock/v1/" + key + "/";
        ensure(
          Number.isSafeInteger(rev) &&
            rev >= 0 &&
            (rev === 0 ? r.sealed === null : !!r.sealed),
        );
        const { value, next } = await run(
          rev ? JSON.parse(await codec.open(ctx + rev, r.sealed)) : undefined,
        );
        if (next) {
          const data = JSON.stringify(next);
          ensure(Buffer.byteLength(data) <= 16777216);
          const sealed = await codec.seal(ctx + (rev + 1), data);
          ensure(
            sealed &&
              sealed !== data &&
              (await codec.open(ctx + (rev + 1), sealed)) === data,
          );
          await sql`UPDATE stock_placements_v1 SET sealed=${sealed},revision=revision+1 WHERE scope=${key}`;
        }
        return value;
      })) as T;
    },
  };
}
export interface StockHost {
  providers: readonly StockImageProvider[];
  route: string;
  ledger: StockLedger;
  identity(): Promise<StockScope>;
  authorize(
    scope: StockScope,
    action: string,
    detail: unknown,
  ): Promise<boolean>;
  approve(
    scope: StockScope,
    input: Selection,
  ): Promise<{ key: string; approval: string; expires: number }>;
  review(scope: StockScope, review: Review, detail: unknown): Promise<boolean>;
  insert(entry: Readonly<Entry>, guard: () => Promise<void>): Promise<void>;
  lookup(entry: Readonly<Entry>): Promise<Confirmation | null>;
  media?: {
    singleAttempt: true;
    transport: NonNullable<ProviderOptions["transport"]>;
    validate(bytes: Uint8Array, image: StockImage): Promise<boolean>;
    blob: {
      put(
        write: {
          id: string;
          key: string;
          revision: number;
          size: number;
          sha256: string;
        },
        body: Uint8Array,
      ): Promise<File>;
      read(key: string, version: string): AsyncIterable<Uint8Array>;
    };
  };
}
const hash = (v: unknown) => sha(JSON.stringify(v));
const copy = structuredClone;
const slot = (x: z.infer<typeof target>) =>
  hash([x.target, x.placement, x.revision]);
const location = (x: z.infer<typeof target>) => hash([x.target, x.placement]);
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
export function managedStockImages(h: StockHost) {
  const route = text.parse(h.route);
  const providers = new Map(h.providers.map((p) => [p.id, p]));
  ensure(
    h.ledger.protected === true &&
      providers.size === h.providers.length &&
      [...providers.values()].every((p) => factories.has(p)),
  );
  async function session() {
    const s = scopeSchema.parse(await h.identity()),
      area = hash([s.tenant, s.project]);
    async function allow(action: string, detail: unknown) {
      ensure(
        same(s, scopeSchema.parse(await h.identity())) &&
          (await h.authorize(copy(s), action, copy(detail))) === true &&
          same(s, scopeSchema.parse(await h.identity())),
      );
    }
    async function audit(r: Review, detail: unknown) {
      const a = review.parse(r);
      ensure(a.operator === s.actor);
      await allow("review", detail);
      ensure((await h.review(copy(s), a, copy(detail))) === true);
    }
    function tx<T>(write: boolean, fn: (st: State) => Promise<T>) {
      return h.ledger.transaction(area, async (st) => {
        ensure(st);
        const value = await fn(st);
        return write
          ? { value: copy(value), next: st }
          : { value: copy(value) };
      });
    }
    function provider(id: string, gate: Gate) {
      const p = providers.get(id);
      ensure(p);
      return factories.get(p)!(gate);
    }
    async function get(id: string, image: string, signal?: AbortSignal) {
      const q = { id, image, route };
      await allow("get", q);
      const v = stockImageSchema.parse(
        await provider(id, async (url) =>
          allow("get", { ...q, url: url.href }),
        ).get(image, signal),
      );
      ensure(v.provider === id && v.id === image);
      await allow("get", q);
      signal?.throwIfAborted();
      return v;
    }
    async function load(key: string) {
      return tx(false, async (st) => {
        const e = st.entries.find((x) => x.key === key);
        ensure(e && e.route === route);
        await allow(e.scope.actor === s.actor ? "inspect" : "operator", e);
        return e;
      });
    }
    async function guard(e: Entry, action: string) {
      ensure(same(e.scope, s) && e.route === route);
      await allow(action, e);
      ensure(e.expires > Date.now());
    }
    async function change(
      e: Entry,
      fn: (st: State, current: Entry) => Promise<void>,
    ) {
      return tx(true, async (st) => {
        const current = st.entries.find((x) => x.key === e.key);
        ensure(current && same(current, e));
        await fn(st, current);
        return current;
      });
    }
    async function begin(e: Entry, request: string) {
      return change(e, async (_, x) => {
        ensure(!x.started && !x.renew && x.stage !== "done");
        x.request = request;
        await guard(x, x.stage);
        x.started = true;
      });
    }
    async function verifyFile(e: Entry, file: File) {
      const media = h.media,
        info = e.input.copy;
      ensure(
        media &&
          info &&
          file.key === e.request &&
          file.size === info.bytes &&
          file.sha256 === info.sha256 &&
          file.revision === 1 &&
          text.safeParse(file.version).success,
      );
      await allow("verify-file", e);
      const digest = createHash("sha256");
      let size = 0;
      for await (const b of media.blob.read(file.key, file.version)) {
        size += b.length;
        ensure(size <= info.bytes);
        digest.update(b);
      }
      ensure(size === info.bytes && digest.digest("hex") === info.sha256);
      await allow("verify-file", e);
    }
    async function complete(
      e: Entry,
      result: string | File | Confirmation,
      r?: Review,
    ) {
      ensure(e.started);
      if (e.stage === "import") await verifyFile(e, result as File);
      return change(e, async (st, x) => {
        await allow("record", x);
        if (r) {
          await audit(r, { entry: e, result });
          st.audit.push({
            r,
            attempt: e.attempt,
            stage: e.stage,
            result: hash(result),
          });
        }
        if (x.stage === "notify") {
          x.notification = text.parse(result);
          x.stage = "insert";
        } else if (x.stage === "import") {
          x.file = copy(result as File);
          x.stage = "insert";
        } else {
          const receipt = z
            .strictObject({ revision: text, binding: text, evidence: text })
            .parse(result);
          ensure(
            receipt.binding === x.binding &&
              receipt.revision !== x.input.revision,
          );
          x.receipt = receipt;
          x.stage = "done";
        }
        delete x.started;
        delete x.request;
      });
    }
    async function receipt(e: Entry) {
      await allow("receipt", e);
      return {
        binding: e.binding,
        scope: e.scope,
        input: e.input,
        notification: e.notification,
        file: e.file,
        receipt: e.receipt,
      };
    }
    async function reconcile(e: Entry, r?: Review) {
      if (e.stage === "done") return receipt(e);
      if (e.stage !== "insert" || !e.started) return null;
      await allow("lookup", e);
      const v = await h.lookup(copy(e));
      if (!v) return null;
      return receipt(await complete(e, v, r));
    }
    async function run(input: Selection) {
      const v = selection.parse(input);
      ensure(
        ["unsplash", "pexels"].includes(v.image.provider) &&
          (!v.copy ||
            (v.image.provider === "pexels" && h.media?.singleAttempt === true)),
      );
      await allow("admit", v);
      const a = z
        .strictObject({ key: text, approval: text, expires: z.number().int() })
        .parse(await h.approve(copy(s), copy(v)));
      const binding = hash([s, route, a.key, v]);
      let e = await tx(true, async (st) => {
        const prev = st.entries.find((x) => x.key === a.key);
        ensure(a.expires > Date.now());
        if (prev) {
          ensure(prev.binding === binding && same(prev.scope, s));
          if (prev.stage === "done" || prev.started) return prev;
          if (!prev.renew) {
            ensure(prev.approval === a.approval && prev.expires === a.expires);
            return prev;
          }
        } else
          ensure(
            !st.legacy.includes(location(v)) &&
              !st.entries.some(
                (x) =>
                  slot(x.input) === slot(v) ||
                  (x.stage !== "done" && location(x.input) === location(v)),
              ),
          );
        ensure(!st.grants.includes(a.approval));
        st.grants.push(a.approval);
        const entry: Entry = prev ?? {
          ...a,
          binding,
          scope: s,
          route,
          input: v,
          attempt: randomUUID(),
          stage:
            v.image.provider === "unsplash"
              ? "notify"
              : v.copy
                ? "import"
                : "insert",
        };
        if (prev) {
          Object.assign(entry, a, { attempt: randomUUID() });
          delete entry.renew;
        } else st.entries.push(entry);
        await guard(entry, "claim");
        return entry;
      });
      if (e.stage === "done" || e.started) return reconcile(e);
      ensure(same(await get(v.image.provider, v.image.id), v.image));
      if (e.stage === "notify") {
        let dispatched = false;
        const p = provider("unsplash", async (url) => {
          if (url.pathname.endsWith("/download")) {
            ensure(
              !dispatched &&
                url.pathname === "/photos/" + v.image.id + "/download",
            );
            e = await begin(e, url.href);
            dispatched = true;
          }
          await guard(e, dispatched ? "notify" : "get");
        });
        const selected = await p.select(v.image.id, undefined, v.image);
        ensure(dispatched && same(stockImageSchema.parse(selected), v.image));
        e = await complete(e, hash([e.attempt, e.request, selected]));
      }
      if (e.stage === "import") {
        const media = h.media!,
          info = v.copy!,
          url = new URL(v.image.urls.original);
        ensure(url.origin === "https://images.pexels.com" && !url.hash);
        await guard(e, "download");
        const signal = AbortSignal.timeout(15000);
        const response = await singleRequest(url, {}, media.transport, signal);
        if (
          response.status !== 200 ||
          response.headers.get("content-type")?.split(";")[0]?.trim() !==
            "image/jpeg"
        ) {
          void response.body?.cancel().catch(() => {});
          throw Error();
        }
        const bytes = await boundedBody(response, signal, info.bytes);
        ensure(
          bytes.length === info.bytes &&
            sha(bytes) === info.sha256 &&
            bytes[0] === 255 &&
            bytes[1] === 216 &&
            (await media.validate(Uint8Array.from(bytes), copy(v.image))) ===
              true,
        );
        const key = "stock/" + area + "/" + e.attempt + ".jpg";
        e = await begin(e, key);
        await guard(e, "import");
        const file = await media.blob.put(
          {
            id: e.attempt,
            key,
            revision: 0,
            size: info.bytes,
            sha256: info.sha256,
          },
          bytes,
        );
        e = await complete(e, file);
      }
      if (e.file) await verifyFile({ ...e, request: e.file.key }, e.file);
      e = await begin(e, e.binding);
      const check = async () => {
        ensure(same(await load(e.key), e));
        await guard(e, "insert");
      };
      await check();
      await h.insert(copy(e), check);
      return reconcile(e);
    }
    return {
      run,
      get,
      async search(input: StockImageSearch, signal?: AbortSignal) {
        const q = parseSearch(input);
        await allow("search", q);
        const ps = Array.from(providers.keys(), (id) =>
          provider(id, async (url) =>
            allow("search", { route, id, url: url.href, q }),
          ),
        );
        const result = await createStockImages(ps, { synthetic: true }).search(
          q,
          signal,
        );
        for (const page of result.results)
          if (page.ok) {
            ensure(
              page.images.length <= q.perPage &&
                page.page === q.page &&
                new Set(page.images.map((x) => x.id)).size ===
                  page.images.length,
            );
            for (const image of page.images)
              ensure(stockImageSchema.parse(image).provider === page.provider);
          }
        await allow("search", q);
        signal?.throwIfAborted();
        return result;
      },
      async inspect(key: string) {
        const e = await load(key);
        await allow("review-inspect", e);
        return e;
      },
      async lookup(key: string) {
        return reconcile(await load(key));
      },
      async resolve(
        key: string,
        decision: "no-effect" | "confirm",
        r: Review,
        proof?: File | string,
      ) {
        const e = await load(key);
        ensure(e.started || (e.stage !== "done" && decision === "no-effect"));
        await audit(r, { stopped: true, e, decision, proof });
        if (decision === "no-effect") {
          ensure(!proof);
          if (e.started && e.stage === "insert") {
            await allow("lookup", e);
            ensure((await h.lookup(copy(e))) === null);
          }
          await change(e, async (st, x) => {
            await allow("no-effect", x);
            st.audit.push({
              r,
              attempt: x.attempt,
              approval: x.approval,
              stage: x.stage,
              request: x.request,
            });
            delete x.started;
            delete x.request;
            x.renew = true;
          });
          return null;
        }
        ensure(decision === "confirm");
        if (e.stage === "insert") return reconcile(e, r);
        ensure(proof);
        await complete(e, proof, r);
        return null;
      },
      async adopt(rows: LegacyPlacement[], expected: string, r: Review) {
        const inv = stockInventory(rows);
        ensure(inv.digest === expected);
        await audit(r, { offline: true, inv });
        return h.ledger.transaction(area, async (old) => {
          ensure(!old);
          await allow("adopt", inv);
          return {
            value: inv.digest,
            next: {
              inventory: expected,
              legacy: inv.rows.map(location),
              quarantined: inv.rows.filter((x) => x.status === "unknown")
                .length,
              entries: [],
              grants: [],
              audit: [{ r, inv }],
            },
          };
        });
      },
      async status() {
        return tx(false, async (st) => {
          await allow("inspect", { area });
          return {
            package: "@absolutejs/stock-images",
            kind: "stock-readiness",
            contract: 1,
            scope: area,
            observedAt: Date.now(),
            protected: true,
            pending: st.entries.filter((e) => e.stage !== "done").length,
            quarantine: st.quarantined,
          };
        });
      },
    };
  }
  async function safe<T>(
    fn: (api: Awaited<ReturnType<typeof session>>) => Promise<T>,
  ) {
    try {
      return await fn(await session());
    } catch {
      throw Error("Stock image operation blocked or awaiting review");
    }
  }
  type API = Awaited<ReturnType<typeof session>>;
  return {
    get: (provider: string, id: string, signal?: AbortSignal) =>
      safe((a) => a.get(provider, id, signal)),
    search: (q: StockImageSearch, signal?: AbortSignal) =>
      safe((a) => a.search(q, signal)),
    select: (input: Selection) => safe((a) => a.run(copy(input))),
    inspect: (key: string) => safe((a) => a.inspect(key)),
    lookup: (key: string) => safe((a) => a.lookup(key)),
    resolve: (...args: Parameters<API["resolve"]>) =>
      safe((a) => a.resolve(...copy(args))),
    adopt: (...args: Parameters<API["adopt"]>) =>
      safe((a) => a.adopt(...copy(args))),
    status: () => safe((a) => a.status()),
  };
}
const legacy = target.extend({
  provider: z.enum(["unsplash", "pexels"]),
  id: text,
  evidence: text.optional(),
  status: z.enum(["verified", "unknown"]),
});
export type LegacyPlacement = z.infer<typeof legacy>;
export function stockInventory(input: LegacyPlacement[]) {
  const rows = z.array(legacy).max(50000).parse(input);
  ensure(rows.every((x) => x.status !== "verified" || x.evidence));
  return { digest: hash(rows), rows };
}
