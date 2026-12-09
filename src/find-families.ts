// Look for church-book families on Geni that a GEDCOM export did not contain. Read only.
//
//   node dist/find-families.js --in unmatched_families.json --out found.ged [--limit N] [--pause 4]
//
// Input: genial's `geni gedcom ... --unmatched` file, one family per entry (father, mother, years,
// children). For each family: search Geni for the father (else the mother) by name, keep up to
// 3 candidates of the right sex whose birth year fits the children's years, and fetch each
// candidate's immediate family. Everything fetched is written as GEDCOM (persons keyed by their
// Geni id, families from Geni's unions), which genial then matches with its usual rules:
//   python -m genial geni gedcom export.ged --extra found.ged --page-plan ...
// Nothing is written to Geni. Families already searched (in <out>.done) are skipped on the next run.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GeniClient } from "./geni-client.js";
import { EnvTokenStore, getOAuthConfig } from "./oauth.js";

const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) {
  (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envFile);
}

interface Fam { family_id: string; first_year?: number; last_year?: number; far?: string | null; mor?: string | null;
  farm?: string | null; children: Array<{ name: string; year?: number }> }
type Node = Record<string, any>;

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

function gedDate(d?: { year?: number; month?: number; day?: number; circa?: boolean }): string | null {
  if (!d?.year) return null;
  const s = [d.day, d.month ? MON[d.month - 1] : undefined, d.year].filter(Boolean).join(" ");
  return d.circa ? `ABT ${s}` : s;
}

// A search name: the given names and the patronym, without farm names after it
function searchName(name: string): string {
  const parts = name.replace(/[.,]/g, " ").split(/\s+/).filter(Boolean);
  const i = parts.findIndex((p) => /(s[eø]n|sen|son|ss[oø]n|d(ot|at)?t?e?r|dtr|sd|dr)$/i.test(p));
  return (i >= 0 ? parts.slice(0, i + 1) : parts.slice(0, 2)).join(" ");
}

function guidOf(n: Node): string | null {
  const g = String(n.guid ?? "");
  if (/^\d{19}$/.test(g)) return g;
  const m = String(n.profile_url ?? n.url ?? "").match(/(\d{19})/);
  return m ? m[1] : null;
}

async function main() {
  const inPath = arg("in"), outPath = arg("out");
  if (!inPath || !outPath) throw new Error("usage: --in unmatched_families.json --out found.ged [--limit N]");
  const limit = Number(arg("limit") ?? Infinity);
  const pauseMs = Number(arg("pause") ?? 4) * 1000;
  const fams: Fam[] = JSON.parse(readFileSync(inPath, "utf-8"));
  const donePath = `${outPath}.done`;
  const done = new Set(existsSync(donePath) ? readFileSync(donePath, "utf-8").split(/\r?\n/).filter(Boolean) : []);
  if (!existsSync(outPath)) writeFileSync(outPath, "0 HEAD\n1 SOUR geni-mcp find-families\n1 CHAR UTF-8\n");
  const written = new Set<string>();
  for (const line of readFileSync(outPath, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^0 (@[^@]+@) (INDI|FAM)/);
    if (m) written.add(m[1]);
  }
  const client = new GeniClient(new EnvTokenStore(), (() => { try { return getOAuthConfig(); } catch { return null; } })());

  let n = 0;
  for (const fam of fams) {
    if (done.has(fam.family_id)) continue;
    if (n++ >= limit) break;
    const years = fam.children.map((c) => c.year).filter((y): y is number => !!y);
    const first = fam.first_year ?? Math.min(...years);
    const last = fam.last_year ?? Math.max(...years);
    let found = 0;
    try {
      for (const [who, sex] of [[fam.far, "male"], [fam.mor, "female"]] as const) {
        if (!who || found) continue;
        const res = await client.searchProfiles(searchName(who));
        await sleep(pauseMs);
        const cands = (res.results ?? []).filter((r: Node) => {
          const by = r.birth?.date?.year;
          const dy = r.death?.date?.year;
          return (!r.gender || r.gender === sex) && (!by || (first - by >= 15 && last - by <= 55))
            && (!dy || dy >= last - 1);
        }).slice(0, 3);
        for (const c of cands) {
          const fam2 = (await client.getImmediateFamily(c.id)) as unknown as { focus: Node; nodes: Record<string, Node> };
          await sleep(pauseMs);
          appendFileSync(outPath, toGedcom(fam2, written));
          found++;
        }
      }
      console.log(`${fam.family_id} ${fam.far ?? ""} / ${fam.mor ?? ""}: ${found} candidate famil${found === 1 ? "y" : "ies"}`);
      appendFileSync(donePath, fam.family_id + "\n");
    } catch (e) {
      console.log(`${fam.family_id}: error ${e instanceof Error ? e.message.slice(0, 120) : e}`);
      if (String(e).includes("401") || String(e).includes("access token")) break;
      await sleep(30_000);
    }
  }
  console.log(`\nSearched ${n} families. GEDCOM: ${outPath}`);
}

// Immediate family as GEDCOM: persons @I<guid>@, unions @F<union-id>@ with partners and children
function toGedcom(f: { focus: Node; nodes: Record<string, Node> }, written: Set<string>): string {
  const nodes = f.nodes ?? {};
  const xref = (pid: string) => { const g = guidOf(nodes[pid] ?? {}); return g ? `@I${g}@` : `@I${pid}@`; };
  const out: string[] = [];
  const famc: Record<string, string[]> = {}, fams: Record<string, string[]> = {};
  const famRecs: string[] = [];
  for (const [id, node] of Object.entries(nodes)) {
    if (!id.startsWith("union-")) continue;
    const fx = `@F${id}@`;
    const lines = [`0 ${fx} FAM`];
    for (const [pid, edge] of Object.entries(node.edges ?? {}) as Array<[string, { rel?: string }]>) {
      if (!pid.startsWith("profile-") || !nodes[pid]) continue;
      if (edge.rel === "partner") {
        lines.push(`1 ${nodes[pid].gender === "female" ? "WIFE" : "HUSB"} ${xref(pid)}`);
        (fams[pid] ??= []).push(fx);
      } else if (edge.rel === "child") {
        lines.push(`1 CHIL ${xref(pid)}`);
        (famc[pid] ??= []).push(fx);
      }
    }
    const md = gedDate(node.marriage?.date);
    if (md) lines.push("1 MARR", `2 DATE ${md}`);
    if (!written.has(fx)) { famRecs.push(...lines); written.add(fx); }
  }
  for (const [id, node] of Object.entries(nodes)) {
    if (!id.startsWith("profile-")) continue;
    const x = xref(id);
    if (written.has(x)) continue;
    written.add(x);
    const name = node.name ?? node.display_name ?? [node.first_name, node.middle_name, node.last_name].filter(Boolean).join(" ");
    out.push(`0 ${x} INDI`, `1 NAME ${String(name).replace(/\n/g, " ")}`);
    if (node.gender) out.push(`1 SEX ${node.gender === "female" ? "F" : node.gender === "male" ? "M" : "U"}`);
    for (const [tag, key] of [["BIRT", "birth"], ["CHR", "baptism"], ["DEAT", "death"], ["BURI", "burial"]]) {
      const d = gedDate(node[key]?.date);
      const place = node[key]?.location?.place_name ?? node[key]?.location?.city;
      if (d || place) { out.push(`1 ${tag}`); if (d) out.push(`2 DATE ${d}`); if (place) out.push(`2 PLAC ${place}`); }
    }
    for (const fx of famc[id] ?? []) out.push(`1 FAMC ${fx}`);
    for (const fx of fams[id] ?? []) out.push(`1 FAMS ${fx}`);
  }
  return [...out, ...famRecs].join("\n") + "\n";
}

main().catch((e) => { console.error("Error:", e instanceof Error ? e.message : e); process.exit(1); });
