# Contributing to saraban

Thank you for considering contributing to `saraban`!

## Development Setup

```bash
pnpm install
```

## Useful Scripts

- `pnpm run test` — Run unit and property tests
- `pnpm run test:coverage` — Run tests with coverage report
- `pnpm run typecheck` — Type-check with TypeScript
- `pnpm run lint` — Check formatting and lint rules with Biome
- `pnpm run lint:fix` — Auto-fix formatting and lint issues
- `pnpm run build` — Build ESM, CJS, IIFE, and `.d.ts` outputs into `dist/`
- `pnpm run check:dist` — Verify built outputs and package exports (build first)
- `pnpm run eval` — Run Thai + English search quality evaluation (MRR / Recall)
- `pnpm run bench` — Run build time, index size, and query latency benchmarks
- `pnpm run bench:compare` — Compare against Fuse.js, MiniSearch, and lunr (first run `pnpm --dir bench install`)
- `pnpm run demo:prepare` — Build and copy the IIFE bundle into `demo/lib/` for `demo/index.html`

## Pull Requests

1. Fork the repository and create a feature branch.
2. Add or update tests for your changes.
3. Make sure `pnpm run lint`, `pnpm run typecheck`, `pnpm run test`, `pnpm run build`, and `pnpm run check:dist` all pass.
4. Open a pull request describing your changes clearly.
