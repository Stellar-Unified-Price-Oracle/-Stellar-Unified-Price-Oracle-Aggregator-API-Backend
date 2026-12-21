# Verification toolchain provenance

`verification/tools.lock.json` pins every formal-verification tool by URL and
SHA-256. This page records why each pin is trusted and what to do when a
checksum stops matching.

## tla2tools.jar

### 2026-12-17: checksum mismatch on v1.8.0

CI failed with:

```
checksum mismatch for tla2tools 1.8.0
  expected ab4694601923fd5ac06452abbf847c366a5054a3d739552085edd6ed986c29ec
  actual   b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7
```

What we checked:

| Check | Result |
|---|---|
| GitHub's server-side digest for the `v1.8.0` `tla2tools.jar` asset | `sha256:b6cd3c35…f6da7f7`, the same as the CI "actual" value, so the bytes CI received are the bytes GitHub serves for that release. |
| Asset metadata | Asset id `888255022`, created `2026-12-16T02:28:23Z` by `github-actions[bot]`: re-uploaded the day before the failure. |
| `v1.8.0` tag target | Commit `7c00e6c4f31e587b17fdd8a9a619ddd150d2bd6e` (master, 2026-12-16), built by upstream CI run `49699245618`. |
| Jar manifest | `X-Git-Revision: 7c00e6c…`, `X-Git-Branch: master`, `Build-TimeStamp: 2026-12-16T02:21:33Z`. |
| `rolling` prerelease | Serves a jar with the same digest (`b6cd3c35…`). |

Conclusion: no tampering. Upstream's CI moves the `v1.8.0` tag to the latest
master build and replaces the asset, so `releases/download/v1.8.0/tla2tools.jar`
is a nightly-style URL. It will keep changing, and re-pinning its new hash would
only last until the next upstream push.

### Current pin: v1.7.4

| Field | Value |
|---|---|
| Release | https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4 (stable, "The Xenophanes release") |
| Tag commit | `5a47802b5c391f59ecdd44117981f4ff8c0656ba` |
| Jar manifest `X-Git-Revision` | `5a47802b5c391f59ecdd44117981f4ff8c0656ba` (matches the tag) |
| Asset id | `184694200`, uploaded `2024-08-08T13:30:39Z` by `github-actions[bot]`, unchanged since |
| SHA-256 | `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88` |
| Pinned URL | `https://api.github.com/repos/tlaplus/tlaplus/releases/assets/184694200` |

The jar was downloaded both through the tag URL and through the asset-id URL.
Both gave the same SHA-256.

The pinned URL names one upload by its **release-asset id**, not a tag and a
file name. If upstream deletes or replaces the asset, the id stops resolving
and the installer fails loudly. It can never serve different bytes under the
same pin. The installer sends `Accept: application/octet-stream` for these
URLs.

`specs/PriceOracle.tla` extends only standard modules (`Naturals`, `Integers`,
`Sequences`, `FiniteSets`), all of which ship with 1.7.4.

## When a pinned checksum stops matching

Don't paste the new "actual" hash into the lock file. Instead:

1. Compare it with GitHub's digest for the asset
   (`gh api repos/<owner>/<repo>/releases/tags/<tag> --jq '.assets[] | {name, digest, updated_at, uploader: .uploader.login}'`).
   A different digest means the download was altered in transit. Stop there
   and treat it as a security incident.
2. Check the asset's `updated_at`, uploader and the tag's target commit, then
   confirm the artifact's own build metadata (for a jar, `META-INF/MANIFEST.MF`)
   names the same commit.
3. Prefer a release that is not rebuilt in place, and pin it by asset id.
4. Record the check in this file in the same PR as the lock change.

## CI

The `Contract tests (cargo)` job runs `cargo test` with no dependency on this
toolchain, so a broken pin can't hide Rust failures. The `Contract formal
verification` job caches `verification/tools/` keyed on the hash of
`verification/tools.lock.json`. A cache entry is only reused for the exact
pins it was built from, and the installer re-verifies the SHA-256 of cached
artifacts before using them.
