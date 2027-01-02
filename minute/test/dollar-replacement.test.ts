import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { applyUniqueReplace } from "../src/patch.js";
import { trySimpleVisualEdit } from "../src/simple-edit.js";

test("replacement preserves special dollar patterns", () => {
  const replacements = ["$&", "$$", "$`", "$'"];

  for (const replacement of replacements) {
    assert.equal(
      applyUniqueReplace("OLD", "OLD", replacement),
      replacement
    );
  }
});

test("replacement preserves dollar patterns when text occurs twice", () => {
  const content = "header OLD\nfooter OLD";

  assert.equal(
    applyUniqueReplace(content, "OLD", "$&", "footer"),
    "header OLD\nfooter $&"
  );
});

test("visual copy edits preserve dollar patterns", () => {
  const dir = mkdtempSync(join(tmpdir(), "minute-dollar-"));
  const file = join(dir, "index.html");

  try {
    writeFileSync(file, "<h1>Hello</h1>");

    assert.ok(
      trySimpleVisualEdit(dir, ["index.html"], 'say "$&" instead')
    );

    assert.equal(
      readFileSync(file, "utf8"),
      "<h1>$&amp;</h1>"
    );

    writeFileSync(file, "<button>Buy</button>");

    assert.ok(
      trySimpleVisualEdit(dir, ["index.html"], 'change button to "$$"')
    );

    assert.equal(
      readFileSync(file, "utf8"),
      "<button>$$</button>"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});