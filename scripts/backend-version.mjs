// npm version: the backend package and the crate take the version the npm package was just given.
import { readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const replace = (path, pattern, line) =>
  writeFileSync(path, readFileSync(path, "utf8").replace(pattern, line));

replace(
  "backend/shelveslabs_data/__init__.py",
  /^__version__ = ".*"$/m,
  `__version__ = "${version}"`,
);
replace("native/Cargo.toml", /^version = ".*"$/m, `version = "${version}"`);
replace(
  "native/Cargo.lock",
  /^name = "shelveslabs-data"\nversion = ".*"$/m,
  `name = "shelveslabs-data"\nversion = "${version}"`,
);
