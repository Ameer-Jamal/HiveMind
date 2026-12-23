import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeExecutable } from "../src/process.js";

test("Homebrew Cellar node paths map to the stable opt symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "node-path-"));
  try {
    const bin = join(root, "Cellar/node/26.1.0/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "node"), "");
    mkdirSync(join(root, "opt"), { recursive: true });
    symlinkSync(join(root, "Cellar/node/26.1.0"), join(root, "opt/node"));
    assert.equal(
      nodeExecutable(join(bin, "node")),
      join(root, "opt/node/bin/node"),
    );
    // A stale Cellar path that the symlink no longer points to is left alone.
    const stale = join(root, "Cellar/node/25.0.0/bin/node");
    assert.equal(nodeExecutable(stale), stale);
    assert.equal(nodeExecutable("/usr/bin/node"), "/usr/bin/node");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
