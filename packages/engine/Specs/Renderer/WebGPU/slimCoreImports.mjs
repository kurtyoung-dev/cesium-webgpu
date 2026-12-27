// @purpose Leads each `@cesium/core` import of a shipped module to the single files that it names, so a spec that runs ten engine modules in Node does not load the hundreds of files behind the core package's index.
// @status ACTIVE
//
// Every module stays the shipped file. The index of the core package is the
// only thing that is replaced: each importing module gets a list of re-exports
// that holds the names it asks for and nothing else.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import { coreSourceDir } from "./wave11SpecHarness.mjs";

const PREFIX = "slim-core:";

function coreFile(name) {
  const file = [`${name}.ts`, `${name}.js`]
    .map((leaf) => path.join(coreSourceDir, leaf))
    .find((candidate) => existsSync(candidate));
  if (file === undefined) {
    throw new Error(`packages/core/Source has no file for the name ${name}`);
  }
  return pathToFileURL(file).href;
}

/** The names that a module takes from the core package, types left out. */
function namesTaken(source) {
  const names = new Set();
  const pattern =
    /^(?:import|export)\s+(type\s+)?\{([^}]*)\}\s*from\s*["']@cesium\/core["']/gm;
  for (const [, typeOnly, list] of source.matchAll(pattern)) {
    for (const part of typeOnly ? [] : list.split(",")) {
      const name = part.replace(/\/\/.*$/gm, "").trim();
      if (name.length > 0 && !name.startsWith("type ")) {
        names.add(name.split(/\s+as\s+/)[0]);
      }
    }
  }
  return names;
}

/** Plain JavaScript; esbuild takes the few files whose syntax needs more than types removed. */
function withoutTypes(source) {
  try {
    return stripTypeScriptTypes(source);
  } catch {
    return transformSync(source, { loader: "ts", target: "es2022" }).code;
  }
}

let registered = false;
/** Installs the hook. Call it before the first engine module is imported. */
export function registerSlimCoreImports() {
  if (registered) {
    return;
  }
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === "@cesium/core" &&
        context.parentURL?.startsWith("file:")
      ) {
        return {
          url: PREFIX + context.parentURL,
          format: "module",
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(PREFIX)) {
        const loaded = nextLoad(url, context);
        return loaded.format === "module-typescript"
          ? {
              ...loaded,
              format: "module",
              source: withoutTypes(String(loaded.source)),
            }
          : loaded;
      }
      const importer = readFileSync(
        fileURLToPath(url.slice(PREFIX.length)),
        "utf8",
      );
      const source = [...namesTaken(importer)]
        .map(
          (name) => `export { default as ${name} } from "${coreFile(name)}";`,
        )
        .join("\n");
      return { format: "module", source, shortCircuit: true };
    },
  });
}

/**
 * Imports the default exports of single core files.
 *
 * @param {...string} names The names as the core package exports them.
 * @returns {Promise<Record<string, any>>} The exports by name.
 */
export async function importCore(...names) {
  const modules = {};
  for (const name of names) {
    modules[name] = (await import(coreFile(name))).default;
  }
  return modules;
}
