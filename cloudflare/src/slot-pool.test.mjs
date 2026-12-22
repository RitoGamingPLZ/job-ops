import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const { outputText } = ts.transpileModule(
  readFileSync(new URL("./slot-pool.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
);
const exports = {};
runInNewContext(outputText, { exports });
const { createSlotPool, extractorPoolSize } = exports;

test("a source never has more scrapes in flight than its pool, served in arrival order", async () => {
  const pool = createSlotPool(2);
  const running = new Set();
  const started = [];
  let peak = 0;
  await Promise.all(
    ["a", "b", "c", "d", "e"].map(async (name) => {
      const slot = await pool.acquire();
      assert.ok(!running.has(slot.index), "a slot is never shared");
      running.add(slot.index);
      started.push(name);
      peak = Math.max(peak, running.size);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running.delete(slot.index);
      slot.release();
      slot.release();
    }),
  );
  assert.equal(peak, 2);
  assert.deepEqual(started, ["a", "b", "c", "d", "e"]);
});

test("releasing twice does not create an extra slot", async () => {
  const pool = createSlotPool(1);
  const first = await pool.acquire();
  first.release();
  first.release();
  await pool.acquire();
  let granted = false;
  void pool.acquire().then(() => {
    granted = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(granted, false);
});

test("only JobSpy gets a pool, within bounds", () => {
  assert.equal(extractorPoolSize("jobspy", undefined), 4);
  assert.equal(extractorPoolSize("jobspy", "2"), 2);
  assert.equal(extractorPoolSize("jobspy", "500"), 10);
  assert.equal(extractorPoolSize("jobspy", "nope"), 4);
  assert.equal(extractorPoolSize("hiringcafe", "8"), 1);
});
