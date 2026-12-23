import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { findFileMentions } from "../src/server/file-mentions.js";
import { linkifyFilePaths, renderMarkdown } from "../src/core/markdown.js";

test("a file:// link inside the cwd renders as one file link", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "uri-"));
  try {
    await writeFile(join(cwd, "a plan.md"), "x");
    const text = `[the plan](${pathToFileURL(join(cwd, "a plan.md")).href})`;
    const found = await findFileMentions("s", cwd, text);
    const map = new Map(found.map((m) => [m.raw, m]));
    const html = linkifyFilePaths(renderMarkdown(text, map), map);
    assert.match(html, /^<p><a class="file-link"[^>]*data-path="a plan\.md"[^>]*>the plan<\/a><\/p>$/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an unconfirmed file:// link shows its path, not raw markdown", () => {
  const html = renderMarkdown("[notes](file:///elsewhere/notes.md)", new Map());
  assert.equal(html, "<p>notes (<code>/elsewhere/notes.md</code>)</p>");
});
