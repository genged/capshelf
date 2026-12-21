# Contributing


```bash
bun install
bun run src/cli.ts <verb> [args]   # run from source
bun run test                       # unit tests (4 workers)
bun run lint                       # Biome lint, bun fmt check, then bun lint with the anti-slop plugin
bun run format                     # format the TypeScript sources with bun fmt
make smoke                         # smoke suites (4 workers)
make e2e                           # build dist/capshelf, then run the e2e suite
make check                         # typecheck, lint, docs freeze, tests, smoke, e2e
make build                         # compile dist/capshelf
bun run build:ui                   # bundle the web UI (bun install runs it too)
```

The end-to-end suite, and therefore `make check`, also needs `python3` on
your `PATH` for the terminal cells.

This repository holds code only. Shared items live in a separate data repo.
The smoke targets in the `Makefile` each create a temporary data repo, so the
tests do not depend on a local fixture. For daily development, run
`bun run src/cli.ts init --new local` in a test project.

To record the demo again, run `./docs/demo/setup.sh`, then `vhs
docs/demo/demo.tape` from the repository root. The setup script builds a
sandbox under `/tmp/capshelf-demo` and compiles the binary that the tape runs.
Recording needs [VHS](https://github.com/charmbracelet/vhs).

The test layers are in [`docs/testing.md`](docs/testing.md). Guidance for
coding agents that work in this repo is in [`AGENTS.md`](AGENTS.md).

