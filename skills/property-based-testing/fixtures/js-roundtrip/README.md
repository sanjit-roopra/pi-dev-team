# fast-check round-trip fixture (#2190)

Minimal JS fixture project for `/property-based-testing`'s fast-check
(JS/TS) path, documented in
[`../../references/languages/javascript.md`](../../references/languages/javascript.md).

- `roundtrip.js` — a pure `encode`/`decode` pair (string reversal; its own
  inverse), the same literal-name round-trip heuristic Python's
  `hypothesis_scaffold.py` looks for, mirrored here for JS/TS.
- `roundtrip.properties.test.js` — the fast-check property test a scaffold
  targeting `encode`/`decode` would generate: `fc.assert(fc.property(...))`
  asserting `decode(encode(x)) === x`.

## Determinism

`package-lock.json` pins every package by integrity hash, so `npm ci` installs the same bytes everywhere.

## Run

```bash
npm ci
npx vitest run
```
