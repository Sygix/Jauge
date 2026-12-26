import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";

const manifests = ["package.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];
const files = manifests.map(path => ({ path, text: readFileSync(path, "utf8") }));
const [action, value] = process.argv.slice(2);
const version = action === "set" ? value : JSON.parse(files[0]!.text).version;
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
assert(typeof version === "string" && semver.test(version), "Expected a stable CLI version X.Y.Z");
for (const { path, text } of files) {
  const manifest = JSON.parse(text);
  assert.equal(manifest.name, "jauge", path);
  if (action === "set") {
    assert(semver.test(manifest.version), `Missing version in ${path}`);
    writeFileSync(path, text.replace(`"version": "${manifest.version}"`, `"version": "${version}"`));
  } else {
    assert.equal(manifest.version, version, `${path} must match package.json`);
  }
}

if (action === "compare") {
  assert(value && /^[a-f0-9]{40}$/.test(value), "Expected a base commit");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  const previous = JSON.parse(git("show", `${value}:cli/package.json`)).version;
  const changed = git("diff", "--name-only", value, "HEAD", "--", ".", "../.claude-plugin")
    .split("\n").some(path => /(?:\.ts|\.json)$/.test(path) && !/(?:\.(spec|test)\.ts|^cli\/(scripts\/|tsconfig.json))$/.test(path));
  if (previous && previous !== version) {
    const old = previous.split(".").map(Number);
    const delta = version.split(".").map((n, i) => Number(n) - old[i]).find(n => n !== 0);
    assert(delta && delta > 0, "CLI version must increase");
  }
  assert(!changed || previous !== version, "Bump the CLI version for plugin changes");
  console.log(`release=${previous !== version}`);
  console.log(`version=${version}`);
} else {
  console.log(version);
}
