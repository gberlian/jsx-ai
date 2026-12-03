# Verification handoff — request 3b1e0568

## Environment and trust boundary

Input: `jsx-ai-head.zip` (git HEAD) and `jsx-ai-tsc.txt` (35 supplied diagnostics).
The execution environment has Node.js 22, npm, and TypeScript 5.8.3, but no Bun or
`bunx` binary. DNS access to `registry.npmjs.org` is unavailable. Therefore
`bun install` could not install the actual `measure-fn`, Stagehand, Bun and Node
type dependencies, and neither the original 188 tests nor the full intended
`bunx tsc --noEmit` acceptance check could be executed.

For a **provisional**, not authoritative, compiler pass, temporary
`node_modules` *outside this overlay* was populated with installed Node type
declarations plus local stand-in declarations for Bun's API, measure-fn 6
and Stagehand v4. The measure-fn signatures and Stagehand lifecycle were
cross-checked against public upstream API documentation. These stand-ins
are NOT included in the overlay or published package. A successful provisional
type-check does not establish type-check success against the real dependencies.

## Original diagnostic classification

- `examples/`: 18 diagnostics (measure-fn v6, Stagehand v4).
- `src/index.test.ts`: 16 diagnostics (two unused imports; provider JSON shape access).
- `src/version.test.ts`: 1 diagnostic (file URL/path overload).
- Production `src/`: 0 diagnostics in supplied error log.

## Required commands (attempted without changing system dependencies)

```
$ bunx tsc --noEmit
exit code: 127
bash: line 1: bunx: command not found

$ bun test
exit code: 127
bash: line 1: bun: command not found

$ bun run build
exit code: 127
bash: line 1: bun: command not found

$ bun run check
exit code: 127
bash: line 1: bun: command not found
```

These are **environment failures**, not passing tests.

## Provisional source and package checks

```
$ tsc -v
Version 5.8.3

$ tsc --noEmit --pretty false
exit code: 0
(no diagnostics; temporary stand-in external dependency declarations in use)

$ tsc -p tsconfig.build.json --pretty false
exit code: 0
(no diagnostics; temporary stand-in external dependency declarations in use)

$ node scripts/fix-esm-imports.mjs
exit code: 0
Verified ESM import specifiers in dist (55 files rewritten)

$ node --input-type=module -e "import('./dist/index.js').then(...root exports...)"
exit code: 0
ESM root import: OK; exports: 50

$ node --input-type=module -e "import('./dist/jsx-runtime.js').then(...exports...)"
exit code: 0
JSX runtime exports: Fragment,jsx,jsxs,md

$ node --check scripts/fix-esm-imports.mjs
exit code: 0
(no output)
```

`dist/` generated successfully with 38 `.js` and 38 `.d.ts` files and is
included in this overlay. No test or fixture files are emitted to `dist/`.

## npm pack --dry-run

This check exited **0** with the provisional dependency declarations
available to prepack's compiler. The `prepack` hook rebuilt the package.
npm reported 78 tarball entries: README, package.json, 38 JS files and
38 declaration files. It reported no tests or fixtures.

```text

> jsx-ai@0.21.4 prepack
> npm run build


> jsx-ai@0.21.4 build
> tsc -p tsconfig.build.json && node scripts/fix-esm-imports.mjs

Verified ESM import specifiers in dist (55 files rewritten)
npm notice
npm notice package: jsx-ai@0.21.4
npm notice Tarball Contents
npm notice 40.1kB README.md
npm notice 7.5kB dist/agent.d.ts
npm notice 15.1kB dist/agent.js
npm notice 812B dist/browser/index.d.ts
npm notice 311B dist/browser/index.js
npm notice 1.5kB dist/browser/screencast.d.ts
npm notice 7.8kB dist/browser/screencast.js
npm notice 8.1kB dist/browser/stagehand.d.ts
npm notice 31.2kB dist/browser/stagehand.js
npm notice 2.4kB dist/errors.d.ts
npm notice 5.0kB dist/errors.js
npm notice 3.3kB dist/index.d.ts
npm notice 1.5kB dist/index.js
npm notice 2.2kB dist/internal/agent-runtime.d.ts
npm notice 811B dist/internal/agent-runtime.js
npm notice 221B dist/internal/auth.d.ts
npm notice 3.0kB dist/internal/auth.js
npm notice 198B dist/internal/errors.d.ts
npm notice 870B dist/internal/errors.js
npm notice 698B dist/internal/json.d.ts
npm notice 1.8kB dist/internal/json.js
npm notice 906B dist/internal/registry.d.ts
npm notice 3.8kB dist/internal/registry.js
npm notice 653B dist/internal/runtime-config.d.ts
npm notice 1.2kB dist/internal/runtime-config.js
npm notice 1.6kB dist/internal/structured-agent-delta.d.ts
npm notice 21.7kB dist/internal/structured-agent-delta.js
npm notice 880B dist/internal/structured-text-delta.d.ts
npm notice 6.4kB dist/internal/structured-text-delta.js
npm notice 1.0kB dist/internal/transport.d.ts
npm notice 7.3kB dist/internal/transport.js
npm notice 2.2kB dist/ir.d.ts
npm notice 23.3kB dist/ir.js
npm notice 129B dist/jsx-dev-runtime.d.ts
npm notice 233B dist/jsx-dev-runtime.js
npm notice 2.2kB dist/jsx-runtime.d.ts
npm notice 9.1kB dist/jsx-runtime.js
npm notice 2.8kB dist/llm.d.ts
npm notice 16.1kB dist/llm.js
npm notice 417B dist/message.d.ts
npm notice 1.2kB dist/message.js
npm notice 802B dist/providers/anthropic.d.ts
npm notice 8.7kB dist/providers/anthropic.js
npm notice 825B dist/providers/gemini.d.ts
npm notice 8.5kB dist/providers/gemini.js
npm notice 208B dist/providers/index.d.ts
npm notice 144B dist/providers/index.js
npm notice 899B dist/providers/openai.d.ts
npm notice 7.3kB dist/providers/openai.js
npm notice 1.0kB dist/providers/provider.d.ts
npm notice 11B dist/providers/provider.js
npm notice 129B dist/render.d.ts
npm notice 5.7kB dist/render.js
npm notice 3.8kB dist/runtimes/codex-app-server.d.ts
npm notice 27.9kB dist/runtimes/codex-app-server.js
npm notice 2.6kB dist/runtimes/codex-common.d.ts
npm notice 2.6kB dist/runtimes/codex-common.js
npm notice 1.1kB dist/runtimes/codex.d.ts
npm notice 18.5kB dist/runtimes/codex.js
npm notice 744B dist/skill.d.ts
npm notice 4.0kB dist/skill.js
npm notice 96B dist/strategies/hybrid.d.ts
npm notice 864B dist/strategies/hybrid.js
npm notice 96B dist/strategies/native.d.ts
npm notice 455B dist/strategies/native.js
npm notice 223B dist/strategies/natural.d.ts
npm notice 2.5kB dist/strategies/natural.js
npm notice 215B dist/strategies/nlt.d.ts
npm notice 4.3kB dist/strategies/nlt.js
npm notice 442B dist/strategies/text-params.d.ts
npm notice 1.6kB dist/strategies/text-params.js
npm notice 380B dist/strategies/xml.d.ts
npm notice 5.4kB dist/strategies/xml.js
npm notice 9.1kB dist/types.d.ts
npm notice 62B dist/types.js
npm notice 115B dist/version.d.ts
npm notice 107B dist/version.js
npm notice 2.9kB package.json
npm notice Tarball Details
npm notice name: jsx-ai
npm notice version: 0.21.4
npm notice filename: jsx-ai-0.21.4.tgz
npm notice package size: 85.5 kB
npm notice unpacked size: 362.1 kB
npm notice shasum: e7f1ebb81e92167718041a445ca1c1f8c06a940e
npm notice integrity: sha512-7j062+zyGKLHB[...]bIEWK/H46SD1w==
npm notice total files: 78
npm notice
jsx-ai-0.21.4.tgz
```

## What must be verified on the real repository

Install the actual declared packages with `bun install`. Then run,
in order, `bunx tsc --noEmit`, `bun test`, `bun run build`, and
`npm pack --dry-run`. Check for zero real TypeScript errors, 188+ test
passes with zero failures, and a tarball without tests or fixtures.
Those acceptance outcomes **have not been established here**.
