const {test, expect} = require("@playwright/test");
const {spawn} = require("node:child_process");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

/* Rich editing: a markdown document is edited on the rendered page, and only
   the blocks the reader touched are written back as new markdown. */

const PROJECT = path.resolve(__dirname, "../..");
let runRoot;
let workspace;
let stateDir;
let server;
let baseURL;

/* Spellings a serializer would normalise (_ emphasis, + bullets, a soft line
   break, a reference link, an indented code block) so an untouched block that
   came back rewritten would show up as a byte difference. */
const DOC = `---
title: Notes
---
# Rich *edit* test

First paragraph with _underscore emphasis_ and __strong__.
It wraps onto a second source line.

Second paragraph to edit.

+ plus bullet
+ another

[ref link][r]

[r]: https://example.com

\`\`\`js
const x = 1;
\`\`\`

\`\`\`mermaid
graph TD
  A-->B
\`\`\`

| a | b |
|---|---|
| 1 | 2 |

    indented code

> quoted *text*

- [ ] open task
- [x] done task

Last line.
`;

const CORPUS = `# Heading with \`code\` and **bold**

Plain words, snake_case_name, 2 * 3, a < b and &amp; entity, \\*literal stars\\*.

Text with **bold**, *italic*, ~~strike~~, <u>under</u>, \`co\`de\`\`, and [a link](https://example.com "Title").

Hard\\
break and ![alt text](images/pic.png).

1. first
2. second
   - nested **bold**
   - nested two
3. third

- item one

  loose paragraph

- item two

> quote line one
> quote line two
>
> - list in quote

* star bullet
* [ ] task in star

#not-a-heading and 1. not a list

https://autolink.example.com and <mailto:me@example.com>
`;

async function availablePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.unref();
    socket.on("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
  });
}

async function waitForFile(file, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { return await fs.readFile(file, "utf8"); }
    catch (_) { await new Promise((resolve) => setTimeout(resolve, 50)); }
  }
  throw new Error(`timed out waiting for ${file}`);
}

test.beforeAll(async () => {
  runRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "reader-rich-")));
  workspace = path.join(runRoot, "workspace");
  stateDir = path.join(runRoot, "state");
  await fs.mkdir(workspace, {recursive: true});
  await fs.mkdir(stateDir, {recursive: true});
  const port = await availablePort();
  server = spawn("python3", [path.join(PROJECT, "scripts", "reader.py"), workspace,
    "--port", String(port), "--no-browser"], {
    cwd: PROJECT, env: {...process.env, READER_DATA_DIR: stateDir},
    stdio: ["ignore", "pipe", "pipe"],
  });
  const token = (await waitForFile(path.join(stateDir, ".reader-token"))).trim();
  baseURL = `http://127.0.0.1:${port}/?t=${encodeURIComponent(token)}`;
});

test.afterAll(async () => {
  try {
    if (server && server.exitCode == null) {
      const stopped = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      await stopped;
    }
  } finally {
    if (runRoot) await fs.rm(runRoot, {recursive: true, force: true});
  }
});

test.beforeEach(async ({context, page}) => {
  await fs.writeFile(path.join(stateDir, "preferences.json"), JSON.stringify({autoSave: false}), "utf8");
  await fs.writeFile(path.join(workspace, "doc.md"), DOC, "utf8");
  await fs.writeFile(path.join(workspace, "corpus.md"), CORPUS, "utf8");
  await fs.writeFile(path.join(workspace, "empty.md"), "", "utf8");
  await fs.writeFile(path.join(workspace, "steps.md"),
    "1. Step one\n   1. sub a\n   2. sub b\n2. Step two\n", "utf8");
  await fs.writeFile(path.join(workspace, "title.md"),
    "- X & Y Calibration\n\n- In Settings, choose a camera.\n- Capture a picture.\n", "utf8");
  await fs.writeFile(path.join(workspace, "bullets.md"),
    "Intro.\n\n- # X & Y Calibration\n- Plain item\n  - Nested item\n\nEnd.\n", "utf8");
  await context.addInitScript(() => {
    const tools = Object.create(null);
    Object.defineProperty(window, "__readerWebMCPTools", {value: tools});
    Object.defineProperty(document, "modelContext", {
      configurable: true,
      value: {registerTool: async (definition) => { tools[definition.name] = definition; }},
    });
  });
  await page.goto(baseURL);
  await expect.poll(() => page.evaluate(() => Object.keys(window.__readerWebMCPTools || {}).length))
    .toBeGreaterThan(0);
});

async function open(page, name) {
  await page.evaluate((file) => window.__readerWebMCPTools.reader_open_document
    .execute({path: file, onUnsaved: "discard"}), path.join(workspace, name));
  await expect(page.locator("#preview")).toHaveAttribute("contenteditable", "true");
}

const source = (page) => page.evaluate(() => document.getElementById("editor").value);

/* Put the caret at the start of the first element matching `selector`. */
async function caretAtStart(page, selector) {
  await page.evaluate((sel) => {
    const node = document.querySelector(sel);
    document.getElementById("preview").focus();
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const text = walker.nextNode();
    const r = document.createRange();
    r.setStart(text, 0);
    r.collapse(true);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }, selector);
}

/* Put the caret at the end of the first element matching `selector`. */
async function caretAtEnd(page, selector) {
  await page.evaluate((sel) => {
    const node = document.querySelector(sel);
    document.getElementById("preview").focus();
    const r = document.createRange();
    r.selectNodeContents(node);
    r.collapse(false);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  }, selector);
}

async function commit(page) {
  await page.evaluate(() => document.getElementById("preview").blur());
}

test("the page is the editor, and only the edited block changes", async ({page}) => {
  await open(page, "doc.md");
  await expect(page.locator('.segmented[aria-label="View mode"]')).toBeHidden();

  await caretAtEnd(page, "#preview > p:nth-of-type(2)");
  await page.keyboard.type(" Now edited.");
  await commit(page);
  expect(await source(page)).toBe(DOC.replace("Second paragraph to edit.", "Second paragraph to edit. Now edited."));

  await page.keyboard.press("ControlOrMeta+s");
  await expect.poll(() => fs.readFile(path.join(workspace, "doc.md"), "utf8"))
    .toBe(DOC.replace("Second paragraph to edit.", "Second paragraph to edit. Now edited."));
});

test("code, diagrams, tables and front matter are locked", async ({page}) => {
  await open(page, "doc.md");
  for (const sel of ["#preview > table.frontmatter", "#preview > pre", "#preview > table:not(.frontmatter)"]) {
    await expect(page.locator(sel).first()).toHaveAttribute("contenteditable", "false");
  }
  await expect(page.locator("#preview > .mermaid-diagram")).toHaveAttribute("contenteditable", "false");
});

test("formatting, new blocks and markdown shortcuts serialize to markdown", async ({page}) => {
  await open(page, "doc.md");
  await caretAtEnd(page, "#preview > p:last-of-type");
  await page.keyboard.press("Enter");
  await page.keyboard.type("## New heading");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Plain then ");
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type("bold");
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type(" and **typed** too.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- one");
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await commit(page);
  expect(await source(page)).toBe(DOC.replace("Last line.\n",
    "Last line.\n\n## New heading\n\nPlain then **bold** and **typed** too.\n\n- one\n- two\n"));
});

test("undo returns to the text before the edit", async ({page}) => {
  await open(page, "doc.md");
  await caretAtEnd(page, "#preview > p:nth-of-type(2)");
  await page.keyboard.type(" extra");
  await commit(page);
  await page.evaluate(() => document.getElementById("preview").focus());
  await page.keyboard.press("ControlOrMeta+z");
  expect(await source(page)).toBe(DOC);
});

test("ticking a task still edits one character", async ({page}) => {
  await open(page, "doc.md");
  await page.locator(".task-list-item input").first().check();
  expect(await source(page)).toBe(DOC.replace("- [ ] open task", "- [x] open task"));
});

test("an empty document can be written from scratch", async ({page}) => {
  await open(page, "empty.md");
  await page.locator("#preview").click();
  await page.keyboard.type("# Title");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Body text.");
  await commit(page);
  expect(await source(page)).toBe("# Title\n\nBody text.\n");
  // An H1 typed as the first block is shown as the document's title.
  await expect(page.locator("#preview > h1")).toHaveClass(/doc-heading/);
});

test("every block survives a DOM round trip unchanged in meaning", async ({page}) => {
  await open(page, "corpus.md");
  const before = await source(page);
  /* Mark every block as touched, so each one is rebuilt from the page. */
  const touched = await page.evaluate(() => {
    const preview = document.getElementById("preview");
    const blocks = [...preview.querySelectorAll(":scope > [data-rb]:not([data-rb-lock])")];
    blocks.forEach((b) => { b.dataset.rd = "1"; });
    preview.focus();
    preview.dispatchEvent(new InputEvent("input", {bubbles: true}));
    return blocks.length;
  });
  expect(touched).toBeGreaterThan(8);
  await commit(page);
  const after = await source(page);
  expect(after).not.toBe(before);          // the blocks really were rewritten
  const html = (md) => page.evaluate((text) => {
    const t = document.createElement("template");
    t.innerHTML = window.marked.parse(text);
    return t.innerHTML.replace(/\s+/g, " ").replace(/> </g, "><").trim();
  }, md);
  expect(await html(after)).toBe(await html(before));
});

test("the markdown source editor comes back as a setting", async ({page}) => {
  await open(page, "doc.md");
  const setting = async () => {
    await page.keyboard.press("ControlOrMeta+,");
    await page.locator('.cat[data-cat="editor"]').click();
    await page.locator('.switch[data-set="markdownSource"]').click();
    await page.keyboard.press("Escape");
  };
  await setting();
  await expect(page.locator('.segmented[aria-label="View mode"]')).toBeVisible();
  await page.locator('.seg[data-mode="edit"]').click();
  await expect(page.locator("#editor")).toBeVisible();
  expect(await page.locator("#editor").inputValue()).toBe(DOC);
  await setting();
  await expect(page.locator("#preview")).toHaveAttribute("contenteditable", "true");
});

test("Backspace at the start of a bullet removes the bullet where it stands", async ({page}) => {
  await open(page, "bullets.md");
  // A nested item loses its bullet and stays at its depth, as a line of its parent.
  await caretAtStart(page, "#preview li li");
  await page.keyboard.press("Backspace");
  await commit(page);
  expect(await source(page)).toBe("Intro.\n\n- # X & Y Calibration\n\n- Plain item\n\n  Nested item\n\nEnd.\n");
  // A top-level item becomes a plain line, keeping its own formatting.
  await caretAtStart(page, "#preview li h1");
  await page.keyboard.press("Backspace");
  await commit(page);
  expect(await source(page)).toBe("Intro.\n\n# X & Y Calibration\n\n- Plain item\n\n  Nested item\n\nEnd.\n");
});

test("the selection bar's outdent removes a top-level bullet", async ({page}) => {
  await open(page, "bullets.md");
  await page.evaluate(() => {
    const li = [...document.querySelectorAll("#preview li")][1];
    document.getElementById("preview").focus();
    const r = document.createRange();
    r.selectNodeContents(li.firstChild);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  const outdent = page.locator('#fmtbar [data-fmt="outdent"]');
  await expect(outdent).toBeEnabled();
  await outdent.click();
  await commit(page);
  expect(await source(page)).toContain("- # X & Y Calibration\n\nPlain item\n\n- Nested item");
});

test("a bullet turned into a heading leaves the list on the page as in the file", async ({page}) => {
  await open(page, "title.md");
  await caretAtStart(page, "#preview li");
  await page.keyboard.press("Backspace");
  await page.evaluate(() => {
    const p = document.querySelector("#preview > p");
    const r = document.createRange();
    r.selectNodeContents(p);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await page.locator('#fmtbar [data-fmt="h1"]').click();
  await commit(page);
  // The list was loose (a blank line between items), so it stays loose.
  expect(await source(page)).toBe("# X & Y Calibration\n\n- In Settings, choose a camera.\n\n- Capture a picture.\n");
  await expect(page.locator("#preview li h1")).toHaveCount(0);
  await expect(page.locator("#preview > h1")).toHaveClass(/doc-heading/);
});

test("Tab only moves list items, never a heading beside a list", async ({page}) => {
  await open(page, "bullets.md");
  await caretAtStart(page, "#preview > p");
  await page.keyboard.press("Tab");
  await commit(page);
  expect(await source(page)).toBe("Intro.\n\n- # X & Y Calibration\n- Plain item\n  - Nested item\n\nEnd.\n");
  await caretAtStart(page, "#preview li:nth-child(2)");
  await page.keyboard.press("Tab");
  await commit(page);
  expect(await source(page)).toBe("Intro.\n\n- # X & Y Calibration\n  - Plain item\n    - Nested item\n\nEnd.\n");
});

test("sub-items under a numbered step can be bullets", async ({page}) => {
  await open(page, "steps.md");
  // From the selection bar.
  await page.evaluate(() => {
    const li = document.querySelector("#preview li li");
    document.getElementById("preview").focus();
    const r = document.createRange();
    r.selectNodeContents(li);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await page.locator('#fmtbar [data-fmt="ul"]').click();
  await commit(page);
  expect(await source(page)).toBe("1. Step one\n   - sub a\n   - sub b\n2. Step two\n");
  // And by typing "1. " at the start of an item, which numbers that level again.
  await caretAtStart(page, "#preview li li");
  await page.keyboard.type("1. ");
  await commit(page);
  expect(await source(page)).toBe("1. Step one\n   1. sub a\n   2. sub b\n2. Step two\n");
  await caretAtStart(page, "#preview li li:nth-child(2)");
  await page.keyboard.type("- ");
  await commit(page);
  expect(await source(page)).toBe("1. Step one\n   - sub a\n   - sub b\n2. Step two\n");
});

test("Backspace then typing a dash turns a numbered sub-item into a bullet", async ({page}) => {
  await open(page, "steps.md");
  await caretAtStart(page, "#preview li li:nth-child(2)");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("- ");
  await commit(page);
  expect(await source(page)).toBe("1. Step one\n   1. sub a\n   - sub b\n2. Step two\n");
  await caretAtStart(page, "#preview li li");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("- ");
  await commit(page);
  expect(await source(page)).toBe("1. Step one\n   - sub a\n   - sub b\n2. Step two\n");
});

test("Shift-Tab moves a nested item up one level", async ({page}) => {
  await open(page, "bullets.md");
  await caretAtStart(page, "#preview li li");
  await page.keyboard.press("Shift+Tab");
  await commit(page);
  expect(await source(page)).toBe("Intro.\n\n- # X & Y Calibration\n- Plain item\n- Nested item\n\nEnd.\n");
});
