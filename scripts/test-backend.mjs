// pnpm test:backend: the standard library's test runner over backend/tests, with $DATA_PYTHON,
// else backend/.venv when it exists, else python3.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const backend = join(dirname(fileURLToPath(import.meta.url)), "..", "backend");
const venv =
  process.platform === "win32"
    ? join(backend, ".venv", "Scripts", "python.exe")
    : join(backend, ".venv", "bin", "python");
const python =
  process.env.DATA_PYTHON ||
  (existsSync(venv) ? venv : process.platform === "win32" ? "python" : "python3");
const result = spawnSync(
  python,
  ["-I", "-B", "-m", "unittest", "discover", "-s", "tests", "-t", ".", "-b"],
  { cwd: backend, stdio: "inherit" },
);
if (result.error) {
  console.error(`[x] could not run ${python}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
