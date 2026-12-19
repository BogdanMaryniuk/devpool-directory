import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

// The production project uses Bundler-style extensionless imports. Resolve
// those imports for Node's native TypeScript test runner; do not alter code.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL) {
      const url = new URL(specifier, context.parentURL);
      if (url.protocol === "file:" && !extname(url.pathname)) {
        const candidate = new URL(`${url.href}.ts`);
        if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
