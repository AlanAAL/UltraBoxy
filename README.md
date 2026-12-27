# UltraBoxy

A performance-focused revision of the supplied BoxyTV provider script for Nuvio. It preserves the original movie and episode matching, quality extraction, original-quality links, HLS variants, codecs, file sizes and multiline cards by default. Use it only for media you are authorized to access.

## Usage

Use `UltraBoxy.js` as the provider script in your existing Nuvio setup. The original CommonJS exports, `getStreams(id, type, season, episode)` and `onSettings()`, are retained.

In provider settings, enter your own authorized FebCloud or FebBox UI value if required. FebCloud takes priority when both are set. No credentials are bundled. Settings can be visible or stored as plain text: do not share them or commit them to Git. Rotate any tokens previously embedded in the original script.

## What changed

- Public ID mapping and share metadata use bounded LRU caches with configurable expiration.
- Complete file/folder listings are cached only if they do not contain embedded stream data. Only fields needed for the original matching and display are retained. Failures are not cached.
- Explicitly paginated listings are requested in parallel batches and consumed in order. Unknown page counts retain sequential discovery.
- Identical simultaneous lookups and overlapping HTTP requests are coalesced in memory; HLS manifests are fetched once per successful lookup instead of once per duplicate rendition.
- HTML data attributes are parsed in a single pass.
- Quality and HLS request concurrency can be bounded independently; the defaults preserve the original unrestricted parallelism for these stages.
- Timing logs report stage durations, request counts/failures, cache hits and deduplication counts without logging URLs or authentication values.
- All original timeout defaults and HLS expansion are retained. No deliberately skipped quality sources in the default configuration.

## Settings

| Setting | Default | Notes |
|---|---:|---|
| `febcloud_ui`, `febbox_ui` | empty | Optional private authorized provider credentials |
| `expand_hls` | true | Set false only if you deliberately want fewer individual variant links |
| `performance_logs` | true | Generic diagnostic summary |
| `mapping_cache_ms` | 86400000 | 24 hours; set 0 to disable |
| `share_cache_ms` | 300000 | 5 minutes; set 0 to disable |
| `file_cache_ms` | 300000 | 5 minutes; set 0 to disable |
| `pagination_concurrency` | 4 | Concurrent known listing pages; 1 for sequential |
| `quality_concurrency` | 0 | 0 = unrestricted; positive = bounded active file pipelines |
| `hls_concurrency` | 0 | 0 = unrestricted; positive = bounded manifest fetches |
| `deadline_ms` | 30000 | Original overall JSON lookup budget |
| `initial_timeout_ms` | 20000 | Original first-attempt limit |
| `retry_timeout_ms` | 4000 | Original retry limit |
| `hls_timeout_ms` | 900 | Original per-manifest timeout |

Cache settings trade freshness for speed. If a listing changes, disable caching temporarily or set a shorter TTL. Lower timeouts, a small concurrency limit, or disabling HLS can omit links when requests are slow. The default preserves the initial request behavior and does not verify actual playback. Result order can vary with concurrent requests.

The provider still returns one completed array; progressive delivery would require verified Nuvio runtime support.

## Testing

Node.js 18+; no runtime dependencies.

```sh
npm run check
npm test
```

The mock suite covers direct and original links, HLS variants and deduplication, card metadata, cache hits and invalidation, credential isolation, coalescing, episode matching, embedded-source freshness and concurrency.

Optional comparison against a locally stored, credential-free original script:

```sh
ULTRABOXY_BASELINE=/path/to/sanitized-original.js npm test
```

### Mock performance comparison

One test run with identical simulated latency (75 ms mapping and share, 100 ms per listing page, 150 ms quality and 50 ms HLS):

| Run | Time | HTTP requests | Links |
|---|---:|---:|---:|
| Original cold | 761 ms | 14 | 11 |
| UltraBoxy cold | 554 ms | 11 | 11 |
| UltraBoxy warm | 202 ms | 5 | 11 |

The output rows matched the sanitized original, including metadata, in this fixture. These are synthetic benchmarks—not real provider response times. The live Nuvio runtime and provider endpoints were not tested. There is no guarantee that a real 20-second lookup will improve by the same percentage.

## Repository

The project is intended to be kept private unless you choose otherwise. The source, tests, and package configuration are ready for an initial commit.
