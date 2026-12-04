import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const requiredFiles = [
  pkg.main,
  pkg.magpie?.page?.file,
  pkg.magpie?.page?.icon,
  ...(pkg.magpie?.panels || []).map((p) => p.file),
];

const missing = requiredFiles.filter((rel) => !rel || !fs.existsSync(path.join(root, rel)));
if (missing.length > 0) {
  console.error("Missing manifest files:", missing);
  process.exit(1);
}

console.log(`Manifest OK: ${pkg.name}@${pkg.version} (service port=${pkg.magpie?.page?.service?.port})`);
