// Apply a page plan to Geni, adding data only: one source document per scanned book page.
//
//   node dist/apply-pages.js --plan <page_plan.json> --log <log.csv> [--limit N] [--dry-run] [--pause 6]
//
// For each page in the plan:
//   1. for each event on the page (a birth read from the scan, a baptism or a burial of a matched
//      person): read the profile; write the date if Geni has none, or refine Geni's year (about-year,
//      month and year) to the exact date when it agrees; skip a full date or a different year (never
//      overwrite), and a baptism before Geni's exact birth date; Geni's place is kept;
//   2. unless the page is already in the log, create one document for the page: the downloaded
//      scan image itself when image_path exists (else only the link), with source_url = the scan
//      on Digitalarkivet and every entry on the page with its transcription link in the
//      description, after checking the first person's documents for the same URL;
//   3. tag the document on everyone matched on the page and their parents.
// A page that already has a document on Geni (document_id in the plan, from genial's
// mappings/geni_documents.csv) gets only its new tags, so people identified later are added to
// the same document.
// Every action is logged; pages and events already done are skipped on the next run.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GeniClient } from "./geni-client.js";
import { EnvTokenStore, getOAuthConfig } from "./oauth.js";

const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) {
  (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envFile);
}

interface Ev { geni_id: string; name: string; field: "birth" | "baptism" | "burial"; date: string; mode?: "add" | "refine";
  place: { city: string; state?: string; country?: string } }
interface Page { doc: { title: string; description: string; source_url: string }; tag_ids: string[]; events: Ev[];
  image_path?: string; document_id?: string | null }

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const csv = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

async function main() {
  const planPath = arg("plan"), logPath = arg("log");
  if (!planPath || !logPath) throw new Error("usage: --plan page_plan.json --log log.csv [--limit N] [--dry-run]");
  const limit = Number(arg("limit") ?? Infinity);
  const pauseMs = Number(arg("pause") ?? 6) * 1000;
  const dry = process.argv.includes("--dry-run");
  const plan: Page[] = JSON.parse(readFileSync(planPath, "utf-8"));

  const done = new Set<string>();
  const pageDoc = new Map<string, string>();
  if (existsSync(logPath)) {
    for (const line of readFileSync(logPath, "utf-8").split(/\r?\n/)) {
      const cols = line.split(",");
      const [, kind, key, action] = cols;
      // A skipped event is looked at again: the rules may have changed (e.g. refining a year).
      if (action === "done" || (action === "skipped" && kind !== "event")) done.add(`${kind}:${key}`);
      const m = line.match(/(document-\d+)/);
      if (kind === "page" && action === "created" && m) pageDoc.set(key, m[1]);
    }
  } else if (!dry) {
    appendFileSync(logPath, "time,kind,key,action,name,detail\n");
  }
  const log = (kind: string, key: string, action: string, name: string, detail = "") => {
    const row = [new Date().toISOString(), kind, key, action, name, detail].map(csv).join(",");
    console.log(row);
    if (!dry) appendFileSync(logPath, row + "\n");
  };

  const client = new GeniClient(new EnvTokenStore(), (() => { try { return getOAuthConfig(); } catch { return null; } })());
  let n = 0;
  for (const page of plan) {
    const url = page.doc.source_url;
    if (done.has(`page:${url}`)) continue;
    if (n++ >= limit) break;
    try {
      for (const ev of page.events) {
        const key = `${ev.geni_id}/${ev.field}`;
        if (done.has(`event:${key}`)) continue;
        const pid = `g${ev.geni_id}`;
        const [y, m, d] = ev.date.split("-").map(Number);
        const prof = (await client.getProfile(pid).catch((e) => {
          if (String(e).includes("403")) return null; throw e; })) as unknown as Record<string, any> | null;
        if (!prof) { log("event", key, "no access", ev.name, `${ev.field} ${ev.date}: cannot read profile`); continue; }
        const cur = prof[ev.field] ?? {};
        const have = cur.date;
        // Add a missing date, or refine a year (or about-year, or month and year) that agrees with
        // the church book to the exact date. A full date or a different year is never changed.
        let action = "added";
        if (have && have.day) {
          log("event", key, "skipped", ev.name, `Geni already has ${ev.field} ${JSON.stringify(have)}`);
          continue;
        }
        if (have && (have.year || have.month)) {
          if (have.year !== y || (have.month && have.month !== m) || have.range) {
            log("event", key, "skipped", ev.name, `conflict: Geni has ${ev.field} ${JSON.stringify(have)}, church book ${ev.date}`);
            continue;
          }
          action = `refined from ${have.circa ? "c. " : ""}${have.month ? have.month + "." : ""}${have.year}`;
        }
        const b = prof.birth?.date;
        if (ev.field === "baptism" && b?.year && b?.month && b?.day && Date.UTC(b.year, b.month - 1, b.day) > Date.UTC(y, m - 1, d)) {
          log("event", key, "skipped", ev.name, `conflict: Geni birth ${b.day}.${b.month}.${b.year} after baptism ${ev.date}`);
          continue;
        }
        const bp = prof.baptism?.date;
        if (ev.field === "birth" && bp?.year && bp?.month && bp?.day && Date.UTC(bp.year, bp.month - 1, bp.day) < Date.UTC(y, m - 1, d)) {
          log("event", key, "skipped", ev.name, `conflict: birth ${ev.date} after Geni baptism ${bp.day}.${bp.month}.${bp.year}`);
          continue;
        }
        // Keep Geni's place when it has one; the parish is only added to a baptism or burial.
        const keep = Object.fromEntries(["city", "county", "state", "country", "place_name"]
          .filter((k) => cur.location?.[k]).map((k) => [k, cur.location[k]]));
        const location = Object.keys(keep).length ? keep : ev.field === "birth" ? undefined : ev.place;
        if (dry) { log("event", key, "would write", ev.name, `${ev.field} ${ev.date} (${action})`); continue; }
        try {
          await client.updateProfile(pid, { [ev.field]: { date: { year: y, month: m, day: d, ...(have?.circa ? { circa: false } : {}) },
            ...(location ? { location } : {}) } } as any);
        } catch (e) {
          // A profile you may not edit (managed by someone else, or private): the page still gets its document.
          if (!String(e).includes("403")) throw e;
          log("event", key, "no access", ev.name, `${ev.field} ${ev.date}: Geni says Access Denied`);
          continue;
        }
        log("event", key, "done", ev.name, `${ev.field} ${ev.date} (${action})`);
      }
      let docId = page.document_id || pageDoc.get(url);
      if (!docId) {
        const docs = (await client.getProfileDocuments(`g${page.tag_ids[0]}`).catch((e) => {
          if (String(e).includes("403")) return { results: [] }; throw e; })).results ?? [];
        docId = docs.find((x) => x.source_url === url || x.title === page.doc.title)?.id;
      }
      if (dry) { log("page", url, "would create", page.doc.title, `tag ${page.tag_ids.join(" ")}`); continue; }
      if (!docId) {
        const img = page.image_path && existsSync(page.image_path) ? readFileSync(page.image_path) : null;
        const fileName = page.image_path ? page.image_path.split(/[\\/]/).pop()!.replace(/^\d+_[0-9a-f-]+/i, url.split("/").pop()!) : undefined;
        const doc = await client.addDocument(img
          ? { ...page.doc, file: img.toString("base64"), file_name: fileName, content_type: "image/jpeg" }
          : page.doc);
        docId = doc.id;
        log("page", url, "created", page.doc.title, `${docId}${img ? ` with image ${(img.length / 1e6).toFixed(1)} MB` : " (link only, no image on disk)"}`);
      }
      const failed: string[] = [];
      for (const t of page.tag_ids) {
        try { await client.tagDocument(docId, `g${t}`); }
        catch (e) { failed.push(`${t} (${e instanceof Error ? e.message.slice(0, 60) : e})`); }
      }
      log("page", url, failed.length ? "partly tagged" : "done", page.doc.title,
        `${docId} tagged ${page.tag_ids.filter((t) => !failed.some((f) => f.startsWith(t))).join(" ")}` + (failed.length ? `; failed ${failed.join("; ")}` : ""));
    } catch (e) {
      log("page", url, "error", page.doc.title, e instanceof Error ? e.message.slice(0, 200) : String(e));
      if (String(e).includes("401") || String(e).includes("access token")) break;
    }
    await sleep(pauseMs);
  }
  console.log(`\nPages handled: ${Math.min(n, plan.length)}. Log: ${logPath}`);
}

main().catch((e) => { console.error("Error:", e instanceof Error ? e.message : e); process.exit(1); });
