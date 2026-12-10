// Bundle the browser editor into web/dist (gitignored): one JS file + index.html.
import { build } from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "web/dist");
await fs.mkdir(out, { recursive: true });
await build({
  entryPoints: [path.join(root, "src/web/main.ts")],
  outfile: path.join(out, "main.js"),
  bundle: true, minify: true, format: "esm", target: "es2022", platform: "browser", logLevel: "warning",
});
// write, not copyFile: copyFile keeps the source mode, and a 0660 file is unreadable for the non-root user in the image
await fs.writeFile(path.join(out, "index.html"), await fs.readFile(path.join(root, "src/web/index.html")));
console.log("web/dist built");
