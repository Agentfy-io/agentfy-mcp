# Wire v2 fixtures

Canonical dashboard ↔ bridge exchanges. The dashboard keeps its own copies and checks that it produces these responses; this repository replays them through a mock dashboard and checks what the bridge sends and renders (`test/wire-fixtures.test.ts`).

| File                         | Scenario                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `catalogue-v2.json`          | A wire-v2 catalogue with an observable tool, an upload tool and a download tool.               |
| `invoke-image.json`          | A call that returns text plus a device screen image.                                           |
| `invoke-error-424.json`      | A device that needs a newer app: `[code] message` with the hint.                               |
| `invoke-catalog-stale.json`  | A call made with an old catalogue hash: one refetch, then one retry with the current hash.     |
| `invoke-upload-chunk.json`   | A 100000-byte upload in 65536-byte chunks (`rest_body` / `rest_reply` are the dashboard half). |
| `invoke-download-chunk.json` | A 100000-byte download in two blobs, saved as `f.bin.bin`.                                     |

Placeholders, expanded by `test/helpers/fixtures.ts`:

- `{{hash}}`: the catalogue hash of `catalogue-v2.json`'s `data`.
- `{{chunk:<offset>:<len>}}`: base64 of bytes `[offset, offset+len)` of a synthetic file whose byte `i` is `i % 251`.
- `{{sha:<len>}}`: SHA-256 (hex) of that file's first `len` bytes.
- `<sha256hex(…)>` / `<same>` in `invoke-upload-chunk.json`: the deterministic upload id, computed by the test.

Tool names are synthetic. The one intended difference from the dashboard's copies: the upload completion text in `invoke-upload-chunk.json` names synthetic tools, because this public repository never names dashboard tools. The bridge passes that text through unchanged, so the difference does not affect what is tested.

Do not edit these files to make a test pass; raise a mismatch in the pull request instead.
