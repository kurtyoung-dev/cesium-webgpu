/**
 * Lets a pure-Node spec execute engine TypeScript that is NOT a leaf module.
 * @purpose Node resolve hook rewriting engine-internal ./x.js specifiers to sibling .ts so specs can execute non-leaf engine TypeScript directly.
 * @status ACTIVE
 *
 * Engine source uses the CesiumJS convention of writing `.js` specifiers even
 * between `.ts` files (the extension the build emits). Node's built-in type
 * stripping does not perform that remap, so `node --test` can only statically
 * import engine `.ts` modules with zero relative imports. That silently pushed
 * every earlier spec toward leaf-only modules and toward re-implementing the
 * logic it wanted to pin — which is exactly how a CPU twin drifts.
 *
 * This registers a synchronous resolve hook (Node >= 22.15) that rewrites a
 * relative `./x.js` specifier to `./x.ts` ONLY when the `.js` does not exist and
 * the sibling `.ts` does. An absolute `file:` specifier is treated the same
 * way, because a mutated copy served from a `data:` URL names its imports like
 * that. It cannot shadow a real build output, and it never touches bare or
 * `node:` specifiers.
 *
 * Usage — the hook must be installed before the modules are loaded, so the spec
 * imports them dynamically:
 *
 *   import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
 *   enableEngineTsResolution();
 *   const { thing } = await import("../../packages/engine/Source/.../Thing.ts");
 */
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

let registered = false;

export function enableEngineTsResolution() {
  if (registered) {
    return;
  }
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      // A mutated copy of an engine module is served from a `data:` URL and
      // names its imports by absolute `file:` URL, so those are remapped too.
      const isAbsoluteFile = specifier.startsWith("file:");
      const isRelativeToFile =
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        typeof context.parentURL === "string" &&
        context.parentURL.startsWith("file:");
      if (specifier.endsWith(".js") && (isAbsoluteFile || isRelativeToFile)) {
        const base = isAbsoluteFile ? undefined : context.parentURL;
        const asJs = new URL(specifier, base);
        if (!fs.existsSync(fileURLToPath(asJs))) {
          const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
          const asTs = new URL(tsSpecifier, base);
          if (fs.existsSync(fileURLToPath(asTs))) {
            return nextResolve(tsSpecifier, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
