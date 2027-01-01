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
  // TypeScript 7 has no API to write declarations; `typescript` is an alias of 6.
  dts: { generator: "tsc" },
  clean: true,
  fixedExtension: false,
  // A bundle that inlines the package keeps its MIT notice.
  banner: { js: "/*! @shelveslabs/data | MIT */" },
  outputOptions: { comments: { legal: true, annotation: true, jsdoc: false } },
});
