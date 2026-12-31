// Übernimmt den Abrufcode aus OpenCode Quota (MIT) samt Lizenz, nur die wirklich gebrauchten Dateien.
// Aufruf: node vendor.mjs <Paketordner von @slkiser/opencode-quota> <Zielordner>
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const [source, target] = process.argv.slice(2).map((path) => resolve(path));
const ENTRIES = ["core/provider-source.js", "core/store.js", "core/persist.js", "core/usage.js", "lib/opencode-auth.js", "lib/provider-metadata.js", "settings/schema.js"];
const seen = new Set(), bare = new Set(), queue = ENTRIES.map((path) => join(source, "dist", path));
while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, name] of readFileSync(file, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)"([^"\n]+)"/g)) {
        if (!name.startsWith(".")) bare.add(name);
        else if (existsSync(resolve(dirname(file), name))) queue.push(resolve(dirname(file), name));
        else console.log(`nicht gefunden: ${name} in ${relative(source, file)}`);
    }
}
rmSync(target, { recursive: true, force: true });
const copy = (from, to) => { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to, { recursive: true }); };
for (const file of seen) {
    const to = join(target, relative(source, file));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(file, "utf8").replace(/\n\/\/# sourceMappingURL=.*\s*$/, "\n"));
}
copy(join(source, "LICENSE"), join(target, "LICENSE"));
copy(join(source, "dist", "data"), join(target, "dist", "data"));
const { name, version, license, repository } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
writeFileSync(join(target, "package.json"), JSON.stringify({ name, version, license, repository, type: "module", private: true }, null, 2) + "\n");
console.log(`${seen.size} Dateien, Version ${version}, fremde Module: ${[...bare].sort().join(", ")}`);
