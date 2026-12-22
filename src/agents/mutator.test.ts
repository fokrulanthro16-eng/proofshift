import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildHardenedBranchName,
  generateSingleLineMutants,
  runMutationGate
} from "./mutator.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proofshift-mutator-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("mutator", () => {
  it("generates safe single-line mutants and skips comments, imports, and loop relational ops", () => {
    const sample = [
      "import { helper } from './helper.js';",
      "// a === b should be ignored",
      "export function check(a: number, b: number, items: number[]): boolean {",
      "  for (let i = 0; i < items.length; i++) {",
      "    if (a === b && items[i] > 10) {",
      "      return true;",
      "    }",
      "  }",
      "  return false;",
      "}"
    ].join("\n");

    const mutants = generateSingleLineMutants(sample, 3);
    expect(mutants).toHaveLength(3);
    expect(mutants[0].line).toBe(5);
    expect(mutants[0].operatorLabel).toBe("=== -> !==");
    expect(mutants[1].line).toBe(6);
    expect(mutants[1].operatorLabel).toBe("return true -> return false");
    expect(mutants[2].line).toBe(9);
    expect(mutants[2].operatorLabel).toBe("return false -> return true");
  });

  it("accepts strong tests that kill mutants and restores exact source SHA-256", async () => {
    const dir = makeTempDir();
    const srcRel = "src/calc.ts";
    const testRel = "src/calc.proofshift.test.ts";
    const srcAbs = path.join(dir, srcRel);
    const testAbs = path.join(dir, testRel);

    const originalCode = [
      "export function isPositiveMatch(a: number, b: number): boolean {",
      "  if (a === b && a > 0) {",
      "    return true;",
      "  }",
      "  return false;",
      "}"
    ].join("\n");

    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(srcAbs, originalCode, "utf8");
    writeFileSync(testAbs, "expect(true).toBe(true);", "utf8");

    const originalHash = createHash("sha256").update(originalCode).digest("hex");

    const gate = await runMutationGate({
      targetRepoPath: dir,
      sourceRelPath: srcRel,
      testFileRelPath: testRel,
      testRunner: async (repoDir) => {
        const current = readFileSync(path.join(repoDir, srcRel), "utf8");
        const isOriginal = current === originalCode;
        return {
          passed: isOriginal,
          exitCode: isOriginal ? 0 : 1,
          output: isOriginal ? "3 passed" : "1 failed"
        };
      }
    });

    expect(gate.accepted).toBe(true);
    expect(gate.testsAdded).toBe(3);
    expect(gate.mutantsTested).toBe(3);
    expect(gate.mutantsKilled).toBe(3);
    expect(gate.caughtMutantDiff).toContain("line 2");
    expect(createHash("sha256").update(readFileSync(srcAbs, "utf8")).digest("hex")).toBe(
      originalHash
    );
  });

  it("rejects weak tests that still pass on mutated code and restores file even on error", async () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, "src"), { recursive: true });
    const srcRel = "src/weak.ts";
    const testRel = "src/weak.proofshift.test.ts";
    const srcAbs = path.join(dir, srcRel);
    const originalCode = "export const ok = (x: number) => (x === 1 ? true : false);\n";

    writeFileSync(srcAbs, originalCode, "utf8");
    writeFileSync(path.join(dir, testRel), "", "utf8");

    const weakGate = await runMutationGate({
      targetRepoPath: dir,
      sourceRelPath: srcRel,
      testFileRelPath: testRel,
      testRunner: async () => ({ passed: true, exitCode: 0, output: "1 passed" })
    });

    expect(weakGate.accepted).toBe(false);
    expect(weakGate.mutantsKilled).toBe(0);
    expect(weakGate.reason).toContain("WEAK_AI_TEST_REJECTED");
    expect(readFileSync(srcAbs, "utf8")).toBe(originalCode);

    let callCount = 0;
    await expect(
      runMutationGate({
        targetRepoPath: dir,
        sourceRelPath: srcRel,
        testFileRelPath: testRel,
        testRunner: async () => {
          callCount += 1;
          if (callCount === 2) {
            throw new Error("Simulated runner crash");
          }
          return { passed: true, exitCode: 0, output: "1 passed" };
        }
      })
    ).rejects.toThrow("Simulated runner crash");

    expect(readFileSync(srcAbs, "utf8")).toBe(originalCode);
    expect(buildHardenedBranchName("src/accessDeep.ts")).toBe("proofshift/harden-accessdeep");
  });
});
