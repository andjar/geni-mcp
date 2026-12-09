// Correct event dates that our own scripts wrote wrongly (genial's mappings/geni_date_fixes.csv).
//
//   node dist/fix-dates.js --fixes <geni_date_fixes.csv> --log <log.csv> [--dry-run] [--pause 6]
//
// A date is changed only when Geni still holds exactly the date we wrote: if anyone has edited it
// since, it is left alone and logged. The event's place is sent back unchanged.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GeniClient } from "./geni-client.js";
import { EnvTokenStore, getOAuthConfig } from "./oauth.js";

const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) {
  (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envFile);
}

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const csv = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const LOC_KEYS = ["city", "county", "state", "country", "place_name"];

async function main() {
  const fixesPath = arg("fixes"), logPath = arg("log");
  if (!fixesPath || !logPath) throw new Error("usage: --fixes geni_date_fixes.csv --log log.csv [--dry-run]");
  const dry = process.argv.includes("--dry-run");
  const pauseMs = Number(arg("pause") ?? 6) * 1000;
  const [head, ...lines] = readFileSync(fixesPath, "utf-8").split(/\r?\n/).filter(Boolean);
  const cols = head.split(",");
  const fixes = lines.map((l) => Object.fromEntries(l.split(",").map((v, i) => [cols[i], v])));
  const done = new Set<string>();
  if (existsSync(logPath)) {
    for (const l of readFileSync(logPath, "utf-8").split(/\r?\n/)) {
      const c = l.split(",");
      if (c[3] === "fixed" || c[3] === "already correct") done.add(c[1]);
    }
  } else if (!dry) appendFileSync(logPath, "time,key,name,action,detail\n");
  const log = (key: string, name: string, action: string, detail: string) => {
    const row = [new Date().toISOString(), key, name, action, detail].map(csv).join(",");
    console.log(row);
    if (!dry) appendFileSync(logPath, row + "\n");
  };

  const client = new GeniClient(new EnvTokenStore(), (() => { try { return getOAuthConfig(); } catch { return null; } })());
  for (const f of fixes) {
    const key = `${f.geni_id}/${f.field}`;
    if (done.has(key)) continue;
    try {
      const prof = (await client.getProfile(`g${f.geni_id}`)) as unknown as Record<string, any>;
      const ev = prof[f.field] ?? {};
      const d = ev.date ?? {};
      const have = d.year && d.month && d.day
        ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : JSON.stringify(d);
      if (have === f.correct) { log(key, f.name, "already correct", have); continue; }
      if (have !== f.wrote) { log(key, f.name, "left alone", `Geni has ${have}, we wrote ${f.wrote}`); continue; }
      const [y, m, dd] = f.correct.split("-").map(Number);
      const location = Object.fromEntries(LOC_KEYS.filter((k) => ev.location?.[k]).map((k) => [k, ev.location[k]]));
      if (dry) { log(key, f.name, "would fix", `${f.wrote} -> ${f.correct}`); continue; }
      await client.updateProfile(`g${f.geni_id}`, { [f.field]: { date: { year: y, month: m, day: dd },
        ...(Object.keys(location).length ? { location } : {}) } } as any);
      log(key, f.name, "fixed", `${f.wrote} -> ${f.correct} (record ${f.record_id})`);
    } catch (e) {
      log(key, f.name, "error", e instanceof Error ? e.message.slice(0, 200) : String(e));
      if (String(e).includes("401") || String(e).includes("access token")) break;
    }
    await sleep(pauseMs);
  }
}

main().catch((e) => { console.error("Error:", e instanceof Error ? e.message : e); process.exit(1); });
