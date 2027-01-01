import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "html"],
      thresholds: {
        lines: 90,
        branches: 85,
        "src/art/**": { lines: 95, branches: 90 },
      },
    },
    projects: [
      { extends: true, test: { name: "unit", include: ["test/*.test.ts"] } },
      { extends: true, test: { name: "package", include: ["test/package/*.test.ts"] } },
    ],
  },
});
