# Library scenarios

Use `withLibraryScenario` from [library-scenario.ts](library-scenario.ts) to run
the production command functions against small, temporary libraries. The same
disk state survives between steps. No account, real catalog or credentials are
needed. Run the [smoke tests](../library-scenario.test.ts) with
`bun test tests/library-scenario.test.ts`.

```ts
await withLibraryScenario(
  {
    orders: {
      one: {
        bundle: 'Bundle',
        products: [{ title: 'Story', files: [{ name: 'story.pdf', body: 'fixture' }] }],
      },
    },
  },
  async (library) => {
    const download = await library.download()
    const audit = await library.audit({ offlineAudit: true })
    expect(download.result.downloaded).toBe(1)
    expect(audit.before).toEqual(download.after)
    expect(audit.result.matchedFiles).toBe(1)
  }
)
```

- Default: CLI-only `Library/`. Supply `libraries`, `routes`, `defaultLibrary` and
  `archiveRoot` as needed for configured scenarios. Use relative fixture paths.
  Filters like `purchaseKeys` and `formatPriority` apply to just one call.
- Catalog payloads are strings or bytes. The mock derives file sizes and MD5s
  and handles GET and HEAD. Supply real fixture bytes for format parsing.
  Trove and unexpected network requests are not supported.
- Use `files` to seed local bytes, `seedMetadata: true` to populate the offline
  catalog, and `seedCache: (resolve) => ...` for cache and transform records.
  Use `resolve` for absolute paths in those records. Never supply live paths.
- Steps include `download`, `audit`, `doctor`, `organize`, `cleanup` and `enrich`.
  Use `library.step(async () => ...)` for other operations and `library.write`
  for manual changes. This exercises command functions, not CLI parsing.
- Each step returns `result`, `requests`, `before` and `after`. Snapshots include
  relative slash-separated file paths with SHA-256 digests, directories, cache
  and metadata. Compare logical fields for repeat runs: reports and timestamps
  can change. Snapshots use production state readers and require parseable state.
- Await each step in order. Do not run concurrent tests with this harness:
  file transfers temporarily replace global fetch. Cleanup restores fetch and
  removes the temporary root even when an assertion throws.
