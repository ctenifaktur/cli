/**
 * Warnings that come with a finished export.
 *
 * The body is the file, so they travel in headers. What matters from outside:
 * they reach stderr and never stdout, they do not change the exit code, and a
 * list the server had to shorten never reads as complete.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";

import { runCli, startStub, tempDir } from "./helpers.mjs";

/** Same encoding as `exportWarningHeaders` in the main repo. */
const encode = (texts) => encodeURIComponent(JSON.stringify(texts));

async function run(args, headers) {
  const stub = await startStub({ exportFile: { filename: "export.xml", content: "<x/>", headers } });
  const cwd = await tempDir();
  const result = await runCli(args, { ...stub, cwd });
  await stub.close();
  assert.equal(result.code, 0);
  assert.equal(await readFile(join(cwd, "export.xml"), "utf8"), "<x/>");
  return result;
}

const EXPORT = ["export", "d1", "--format", "pohoda"];
const STATEMENT = ["export-statement", "s1", "--format", "gpc"];

describe("export warnings", () => {
  const cases = [
    [
      "every text arrived",
      { "X-Export-Warning-Count": "2", "X-Export-Warnings": encode(["Faktura #1: chybí kurz.", "Příliš žluťoučký kůň."]) },
      "Upozornění k exportu (2), „#1“ na začátku řádku je první id v příkazu:\n  - Faktura #1: chybí kurz.\n  - Příliš žluťoučký kůň.\n",
      { warningCount: 2, warnings: ["Faktura #1: chybí kurz.", "Příliš žluťoučký kůň."] },
    ],
    [
      "the server shortened the list",
      { "X-Export-Warning-Count": "5", "X-Export-Warnings": encode(["První."]) },
      "Upozornění k exportu (5):\n  - První.\n  Další (4) uvidíte při stejném exportu v aplikaci.\n",
      { warningCount: 5, warnings: ["První."] },
    ],
    [
      "not even the first text fitted",
      { "X-Export-Warning-Count": "1" },
      "Upozornění k exportu (1):\n  Znění uvidíte při stejném exportu v aplikaci.\n",
      { warningCount: 1, warnings: [] },
    ],
    [
      "the texts are unreadable",
      { "X-Export-Warning-Count": "1", "X-Export-Warnings": "%E0%A4%A" },
      "Upozornění k exportu (1):\n  Znění uvidíte při stejném exportu v aplikaci.\n",
      { warningCount: 1, warnings: [] },
    ],
    ["there are none", { "X-Export-Warning-Count": "0" }, "", { warningCount: 0, warnings: [] }],
    // An older server: unknown is not zero, so the document stays silent.
    ["the server does not send a count", {}, "", {}],
  ];

  for (const [name, headers, stderr, fields] of cases) {
    test(`${name}: prose`, async () => {
      const result = await run(EXPORT, headers);
      assert.equal(result.stdout, "export.xml\n");
      assert.equal(result.stderr, stderr);
    });

    test(`${name}: --json`, async () => {
      const result = await run(["--json", ...EXPORT], headers);
      assert.deepEqual(JSON.parse(result.stdout), { file: "export.xml", ...fields });
      assert.equal(result.stderr, "");
    });
  }

  test("control characters from a document do not reach the terminal", async () => {
    const result = await run(EXPORT, {
      "X-Export-Warning-Count": "1",
      "X-Export-Warnings": encode(["Dodavatel \u001b[2J\nX"]),
    });
    assert.equal(result.stderr, "Upozornění k exportu (1):\n  - Dodavatel  [2J X\n");
  });
});

describe("statement number collision", () => {
  test("is a sentence on stderr", async () => {
    const result = await run(STATEMENT, { "X-Statement-Number-Collision": "true" });
    assert.equal(result.stdout, "export.xml\n");
    assert.match(result.stderr, /^Upozornění: výpis v jiné měně má stejné číslo výpisu pro export\./);
  });

  test("is a field under --json, left out when the server says nothing", async () => {
    const collision = await run(["--json", ...STATEMENT], { "X-Statement-Number-Collision": "true" });
    assert.deepEqual(JSON.parse(collision.stdout), { file: "export.xml", statementNumberCollision: true });
    const silent = await run(["--json", ...STATEMENT], {});
    assert.deepEqual(JSON.parse(silent.stdout), { file: "export.xml" });
  });
});
