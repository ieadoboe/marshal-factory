import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

// Written by hooks/statusline.sh from Claude Code's status line, so it exists only on the Mac
// that runs Claude Code. Elsewhere (a Vercel deploy) the panel gets null and hides the card.
const USAGE_PATH = join(homedir(), ".config/marshal-factory/usage.json");

const window = z.object({ used_percentage: z.number(), resets_at: z.number() }).nullish();
const usageSchema = z.object({ at: z.number(), five_hour: window, seven_day: window });

export async function GET() {
  try {
    return Response.json(usageSchema.parse(JSON.parse(await readFile(USAGE_PATH, "utf8"))));
  } catch {
    return Response.json(null);
  }
}
