/**
 * TypeScript's bundler-resolution emitter preserves extensionless source
 * specifiers. Node ESM requires explicit .js endings, including in .d.ts
 * for consumers using NodeNext. Rewrite only static import/export specifiers
 * and literal dynamic imports; fail if a local target is missing.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const dist = resolve("dist");
if (!existsSync(join(dist, "index.js")) || !existsSync(join(dist, "index.d.ts"))) {
  throw new Error("Missing compiled ESM and declarations in dist");
}

function* files(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) yield* files(path);
    else if (item.isFile() && (path.endsWith(".js") || path.endsWith(".d.ts")))
      yield path;
  }
}

const imports = /(\b(?:from|import)\s*(?:\(\s*)?["'])(\.{1,2}\/[^"']+)(["'])/g;
let filesUpdated = 0;
for (const path of files(dist)) {
  const source = readFileSync(path, "utf8");
  const output = source.replace(imports, (match, prefix, specifier, quote) => {
    if (/\.(?:js|mjs|cjs|json|node)$/.test(specifier)) return match;
    const target = resolve(dirname(path), specifier);
    const extension = existsSync(`${target}.js`)
      ? ".js"
      : existsSync(join(target, "index.js"))
        ? "/index.js"
        : null;
    if (!extension)
      throw new Error(`Could not resolve ${specifier} from ${path}`);
    return `${prefix}${specifier}${extension}${quote}`;
  });
  if (output !== source) {
    writeFileSync(path, output);
    filesUpdated++;
  }
}
console.log(`Verified ESM import specifiers in dist (${filesUpdated} files rewritten)`);
