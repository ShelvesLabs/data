// npm version: the backend package takes the version the npm package was just given.
import { readFileSync, writeFileSync } from "node:fs";

const init = "backend/shelveslabs_data/__init__.py";
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const text = readFileSync(init, "utf8");
writeFileSync(init, text.replace(/^__version__ = ".*"$/m, `__version__ = "${version}"`));
