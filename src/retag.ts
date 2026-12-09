// Re-tag documents whose tags were sent with Big Tree ids (g6000...) and so were not stored.
//
//   node dist/retag.js <log.csv> [<log2.csv> ...] [--pause 6]
//
// Reads every "document-<n> tagged <id> <id> ..." in the given apply-plan logs (and
// "document-<n> ... tagged on ..." rows with a geni_id column), and tags each id again
// through GeniClient.tagDocument, which now resolves the profile's own id first.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GeniClient } from "./geni-client.js";
import { EnvTokenStore, getOAuthConfig } from "./oauth.js";

const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) {
  (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envFile);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pi = process.argv.indexOf("--pause");
  const pauseMs = (pi > 0 ? Number(process.argv[pi + 1]) : 6) * 1000;
  const files = process.argv.slice(2).filter((a, i, all) => a !== "--pause" && all[i - 1] !== "--pause");
  const pairs: Array<[string, string]> = [];
  for (const f of files) {
    for (const line of readFileSync(f, "utf-8").split(/\r?\n/)) {
      const m = line.match(/(document-\d+) tagged ((?:\d{19} ?)+)/);
      if (m) for (const id of m[2].trim().split(/\s+/)) pairs.push([m[1], id]);
    }
  }
  const client = new GeniClient(new EnvTokenStore(), (() => { try { return getOAuthConfig(); } catch { return null; } })());
  const seen = new Set<string>();
  for (const [doc, id] of pairs) {
    const key = `${doc}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await client.tagDocument(doc, `g${id}`);
      console.log(`tagged ${id} in ${doc}`);
    } catch (e) {
      console.log(`FAILED ${id} in ${doc}: ${e instanceof Error ? e.message : e}`);
    }
    await sleep(pauseMs);
  }
  console.log(`${seen.size} tags sent.`);
}

main().catch((e) => { console.error("Error:", e instanceof Error ? e.message : e); process.exit(1); });
