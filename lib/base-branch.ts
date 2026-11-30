import { loadLimits } from "./config";

export const DEFAULT_BASE_BRANCH = "main";

/** The branch a repo's jobs start from and open pull requests against; names match without regard to case. */
export function baseBranchFor(baseBranches: Readonly<Record<string, string>>, repo: string) {
  const wanted = repo.toLowerCase();
  const hit = Object.entries(baseBranches).find(([name]) => name.toLowerCase() === wanted);
  return hit?.[1] ?? DEFAULT_BASE_BRANCH;
}

export const baseBranchOf = (repo: string) => baseBranchFor(loadLimits().baseBranches, repo);
