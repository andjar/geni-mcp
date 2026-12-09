// Apply a write plan to Geni, adding data only.
//
//   node dist/apply-plan.js --plan <plan.json> --log <log.csv> [--limit N] [--dry-run] [--pause 8]
//
// Each plan item adds one event (baptism or burial) and one source document. For every item:
//   1. read the profile; skip it if the event already has a date (never overwrite), or if Geni's
//      exact birth date is after the baptism (a conflict for a human to look at);
//   2. write the event (date + place);
//   3. read the profile's documents; skip the source if one with the same URL or title exists;
//      otherwise create it and tag it on the person (and the parents for a baptism).
// Every action is appended to the log as CSV. Items already in the log as done are skipped, so a
// run can be stopped (Ctrl+C) and started again.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GeniClient } from "./geni-client.js";
import { EnvTokenStore, getOAuthConfig } from "./oauth.js";

const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) {
  (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envFile);
}

interface PlanItem {
  geni_id: string;
  name: string;
  field: "baptism" | "burial";
  date: string; // YYYY-MM-DD
  place: { city: string; state?: string; country?: string };
  doc: { title: string; description: string; source_url: string };
  tag_ids: string[]; // profiles to tag, the person first
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function csv(v: unknown): string {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  const planPath = arg("plan");
  const logPath = arg("log");
  if (!planPath || !logPath) throw new Error("usage: --plan plan.json --log log.csv [--limit N] [--dry-run]");
  const limit = Number(arg("limit") ?? Infinity);
  const pauseMs = Number(arg("pause") ?? 8) * 1000;
  const dry = process.argv.includes("--dry-run");
  const plan: PlanItem[] = JSON.parse(readFileSync(planPath, "utf-8"));

  const done = new Set<string>();
  if (existsSync(logPath)) {
    for (const line of readFileSync(logPath, "utf-8").split(/\r?\n/)) {
      const m = line.match(/^[^,]*,(\d{19}),.*?,(baptism|burial),(done|skipped),/);
      if (m) done.add(`${m[1]}:${m[2]}`);
    }
  } else {
    appendFileSync(logPath, "time,geni_id,name,field,action,detail\n");
  }
  const log = (it: PlanItem, action: string, detail = "") => {
    const row = [new Date().toISOString(), it.geni_id, it.name, it.field, action, detail].map(csv).join(",");
    console.log(row);
    if (!dry) appendFileSync(logPath, row + "\n");
  };

  const client = new GeniClient(new EnvTokenStore(), (() => { try { return getOAuthConfig(); } catch { return null; } })());
  let n = 0;
  for (const it of plan) {
    if (n >= limit) break;
    if (done.has(`${it.geni_id}:${it.field}`)) continue;
    n++;
    const pid = `g${it.geni_id}`;
    const [y, m, d] = it.date.split("-").map(Number);
    try {
      const prof = (await client.getProfile(pid)) as unknown as Record<string, any>;
      const existing = prof[it.field];
      if (existing?.date && (existing.date.year || existing.date.day)) {
        log(it, "skipped", `Geni already has ${it.field} ${JSON.stringify(existing.date)}`);
        continue;
      }
      const b = prof.birth?.date;
      if (it.field === "baptism" && b?.year && b?.month && b?.day) {
        const birth = Date.UTC(b.year, b.month - 1, b.day);
        if (birth > Date.UTC(y, m - 1, d)) {
          log(it, "skipped", `conflict: Geni birth ${b.day}.${b.month}.${b.year} after baptism ${it.date}`);
          continue;
        }
      }
      if (dry) {
        log(it, "would write", `${it.field} ${it.date}; source "${it.doc.title}"; tag ${it.tag_ids.join(" ")}`);
        continue;
      }
      await client.updateProfile(pid, { [it.field]: { date: { year: y, month: m, day: d }, location: it.place } } as any);
      let detail = `${it.field} ${it.date}`;
      const docs = (await client.getProfileDocuments(pid)).results ?? [];
      const dup = docs.find((x) => x.source_url === it.doc.source_url || x.title === it.doc.title);
      if (dup) {
        detail += `; source exists (${dup.id})`;
      } else {
        const doc = await client.addDocument({ ...it.doc, date: { year: y, month: m, day: d } });
        const tagged: string[] = [];
        for (const t of it.tag_ids) {
          try {
            await client.tagDocument(doc.id, `g${t}`);
            tagged.push(t);
          } catch (e) {
            detail += `; tag ${t} failed: ${e instanceof Error ? e.message.slice(0, 80) : e}`;
          }
        }
        detail += `; source ${doc.id} tagged ${tagged.join(" ")}`;
      }
      log(it, "done", detail);
    } catch (e) {
      log(it, "error", e instanceof Error ? e.message.slice(0, 200) : String(e));
      if (String(e).includes("401") || String(e).includes("access token")) break; // token expired
    }
    await sleep(pauseMs);
  }
  console.log(`\n${n} items handled. Log: ${logPath}`);
}

main().catch((e) => {
  console.error("Error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
