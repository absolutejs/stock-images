# Stock Images 0.3

Install one shared copy of this package with the 0.2 Unsplash and Pexels adapters. Keep credentials and factories on the server. Direct adapter methods reject live calls. Use synthetic: true with stub transports only for offline fixtures, including createStockImages(providers, { synthetic: true }).

## Cutover

Stop writers and inventory every old target, revision, placement, provider and image ID. Verify owners, notification and insertion evidence independently. Mark any uncertainty as unknown. Keep original receipts separately protected. Do not guess a placement or omit incomplete files. Block that project until the inventory can cover all placements. Compute stockInventory(rows), compare its digest to the reviewed manifest and call api.adopt(rows, approvedDigest, review) once per project. Review even an empty inventory. Adoption sends nothing. It permanently fences legacy target and placement pairs across revisions. Use a new placement only for independently approved new work.

## Live contract

Apply stockLedgerDDL once. Use postgresStockLedger(bunSQL, codec) with host authenticated encryption binding the supplied context as associated data, or a protected StockLedger serializing each scope with atomic commit and durable reads. Preserve the ledger across restarts and restores. PostgreSQL serializes a project into one bounded row. Plan a partitioned host implementation before reaching 16 MiB of state.

```ts
const api = managedStockImages({
  ...host,
  ledger: postgresStockLedger(db, codec),
  route: "studio-production-v1",
  providers: [
    createUnsplashProvider({ apiKey, appName, singleAttempt: true, transport }),
    createPexelsProvider({ apiKey: pexelsKey, singleAttempt: true, transport })
  ]
})
const image = await api.get("unsplash", imageId)
const receipt = await api.select({ target, revision, placement, image })
```

- Bind identity to verified tenant, project and actor. Pin the route to a provider account and configuration. Authorize each action and exact detail against current permissions. Use a single-attempt host egress transport restricted to each provider's exact API origin. Disable redirects, caching and all retries, including GET. Bound DNS, network time and response reads.
- approve must verify the entire normalized selection against independent host approval and return a stable business key, unique approval ID and fixed expiry in epoch milliseconds. Recheck withdrawal and target revision at each sensitive step. Treat descriptions as untrusted. Preserve all attribution, license, photographer and usage fields and original Unsplash hotlinks. Keep publication separate.
- Optional Pexels copy requires approved bytes and sha256, a separate single-attempt transport limited to https://images.pexels.com, a bounded host JPEG decoder checking format, dimensions and safety, and a managed Blob client scoped to the same project. The limit is 12 MiB. Retain referenced versions and account for orphaned uploads during review.
- insert must use the supplied guard immediately before a revision-checked transaction and fence concurrent revocation in that transaction. Persist the operation binding with the actual committed placement. lookup must independently compare target, prior and new revision, placement, exact image, file and attribution against durable state before returning binding, committed revision and evidence reference. Never echo the request as proof.
- Treat errors or a null receipt as unresolved. Use inspect(key) under operator permission and lookup(key) to reconcile without sending. resolve(key, "confirm", review, proof) requires verified notification evidence or an exact Blob descriptor. Insertion confirmation uses lookup. Only accept resolve(key, "no-effect", review) after independently establishing that the worker stopped and the current step had no effect. Require a fresh approval under the original business key for continuation. Never automatically retry an uncertain step. Review must authenticate operator, reason and independent evidence against the exact action and attempt. Keep operator access separate.
- Provide api.status() to Doctor through trusted evidence wiring. Investigate pending and quarantined work independently of provider availability. The optional /health export reports provider outcomes.
