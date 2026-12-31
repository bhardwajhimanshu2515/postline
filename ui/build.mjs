// Bundles the stats view into one self-contained HTML file: dist-ui/stats.html
import { build } from "esbuild";
import fs from "node:fs";

const out = await build({
  entryPoints: ["ui/stats.tsx"],
  bundle: true,
  minify: true,
  write: false,
  outdir: "dist-ui",
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});
const file = (ext) => out.outputFiles.find((f) => f.path.endsWith(ext)).text;
fs.mkdirSync("dist-ui", { recursive: true });
fs.writeFileSync(
  "dist-ui/stats.html",
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Postline stats</title>
<style>${file(".css")}</style></head><body><div id="root"></div>
<script>${file(".js").replace(/<\/script/gi, "<\\/script")}</script></body></html>
`,
);
