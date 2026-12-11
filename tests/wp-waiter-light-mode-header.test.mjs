import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepoFile = (relPath) =>
  fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

const WAITER_UI = readRepoFile("app/components/WaiterUI.js");
const WAITER_PAGE = readRepoFile("app/waiter/page.js");

function headersOf(source) {
  return [...source.matchAll(/<header className="([^"]+)"/g)].map(
    (match) => match[1]
  );
}

describe("BONO-WAITER-LIGHT-MODE-HEADER-BACKGROUND-1", () => {
  test("the light-mode header no longer paints a full-width orange strip", () => {
    const headers = headersOf(WAITER_UI);
    assert.ok(headers.length > 0, "WaiterUI must render a header");

    for (const className of headers) {
      assert.match(className, /\bbg-transparent\b/);
      assert.doesNotMatch(className, /(?:^|\s)bg-\[#FF5E00\]/);
    }

    // Page skeleton uses the same transparent header background.
    const skeletonHeaders = headersOf(WAITER_PAGE);
    assert.ok(skeletonHeaders.length > 0, "Waiter page must render a skeleton header");
    for (const className of skeletonHeaders) {
      assert.match(className, /\bbg-transparent\b/);
      assert.doesNotMatch(className, /(?:^|\s)bg-\[#FF5E00\]/);
    }
  });

  test("dark-mode header styling and the approved light palette are unchanged", () => {
    const [header] = headersOf(WAITER_UI);

    // Dark mode was already transparent and borderless; those tokens stay.
    assert.match(header, /dark:border-transparent/);
    assert.match(header, /dark:border-none/);
    assert.match(header, /dark:shadow-none/);

    // The page still uses the Soft Enterprise White palette.
    assert.match(WAITER_UI, /bg-\[#F3F5F7\] dark:bg-\[#12131A\]/);
    assert.match(WAITER_PAGE, /bg-\[#F3F5F7\] dark:bg-\[#12131A\]/);

    // No replacement background/gradient/border was introduced on the header.
    assert.doesNotMatch(header, /gradient/);
    assert.doesNotMatch(header, /bg-\[#(?!F3F5F7|12131A)[0-9A-Fa-f]{6}\]/);
  });
});
