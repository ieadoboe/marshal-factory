import { expect, test } from "bun:test";
import { baseBranchFor } from "./base-branch";

test("a repo uses its configured base branch, matched without regard to case, else main", () => {
  const configured = { "Me/Townsquar": "develop" };
  expect(baseBranchFor(configured, "me/townsquar")).toBe("develop");
  expect(baseBranchFor(configured, "me/other")).toBe("main");
  expect(baseBranchFor({}, "me/townsquar")).toBe("main");
});
