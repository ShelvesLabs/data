import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    art: "src/art/index.ts",
    backend: "src/backend/index.ts",
    cache: "src/cache/index.ts",
    history: "src/history/index.ts",
    sync: "src/sync/index.ts",
    testing: "src/testing/index.ts",
  },
  format: ["esm", "cjs"],
  platform: "neutral",
  target: "es2020",
  // Declarations through the TypeScript 6 API (the `typescript` alias); TS 7 only typechecks.
  dts: { generator: "tsc" },
  clean: true,
  // `.js` / `.cjs` and `.d.ts` / `.d.cts`, as the exports map expects.
  fixedExtension: false,
  // A bundle that inlines the package keeps its MIT notice.
  banner: { js: "/*! @shelveslabs/data | MIT */" },
  outputOptions: { comments: { legal: true, annotation: true, jsdoc: false } },
});
