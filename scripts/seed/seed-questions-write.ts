/**
 * Seed profillerine 4 objektif soruyu yazar. KURU ÇALIŞTIRMA VARSAYILAN; yazmak için `--apply`.
 * Idempotent: ikinci koşu "değişiklik yok" der. Yalnız `is_seed_profile` + `is_test_account`
 * profillere yazar (iki bayrak kapısı); `is_test_account`'a dokunmaz.
 *
 *   cd qulo-server && npx tsx <yol>/scripts/seed/seed-questions-write.ts            # kuru
 *   cd qulo-server && npx tsx <yol>/scripts/seed/seed-questions-write.ts --apply    # yazar
 *   --file <json>  (varsayılan: scripts/seed/data/seed-questions-2026-12.json)
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseFlags } from "./cli-args.js";
import { createSeedClient } from "./cli-env.js";
import { dogrula, parcala, planla, type MevcutSoru, type SeedSoruSeti } from "./seed-questions-lib.js";

const VARSAYILAN = fileURLToPath(new URL("./data/seed-questions-2026-12.json", import.meta.url));

async function main() {
  const f = parseFlags(process.argv.slice(2), { bool: ["--apply"], value: ["--file"] });
  const yaz = f.has("--apply");
  const setler = JSON.parse(readFileSync(f.get("--file") ?? VARSAYILAN, "utf8")) as SeedSoruSeti[];

  const hatalar = dogrula(setler);
  if (hatalar.length) throw new Error(`veri dosyası geçersiz:\n- ${hatalar.join("\n- ")}`);

  const db = createSeedClient();
  const ids = setler.map((s) => s.user_id);

  // İki bayrak kapısı: dosyadaki her id gerçekten seed mi?
  const seedler = new Map<string, { locale: string | null }>();
  for (const parca of parcala(ids)) {
    const { data, error } = await db.from("users").select("id, locale, is_seed_profile, is_test_account").in("id", parca);
    if (error) throw error;
    for (const u of data ?? []) if (u.is_seed_profile === true && u.is_test_account === true) seedler.set(u.id, { locale: u.locale });
  }
  const seedDegil = ids.filter((id) => !seedler.has(id));
  if (seedDegil.length) throw new Error(`seed olmayan / bulunamayan id (yazma kapısı): ${seedDegil.join(", ")}`);

  const mevcut: MevcutSoru[] = [];
  for (const parca of parcala(ids)) {
    const { data, error } = await db.from("questions")
      .select("id, user_id, order_num, question_text, answer_1, answer_2, answer_3, answer_4, correct_answer, category, hint_text")
      .in("user_id", parca);
    if (error) throw error;
    mevcut.push(...((data ?? []) as MevcutSoru[]));
  }

  const plan = setler.flatMap((s) => planla(s, mevcut.filter((m) => m.user_id === s.user_id), seedler.get(s.user_id)?.locale ?? "tr"));
  const say = (t: string) => plan.filter((p) => p.tur === t).length;
  console.log(`${setler.length} seed · güncelle ${say("guncelle")} · ekle ${say("ekle")} · sil ${say("sil")} · ${yaz ? "YAZILIYOR" : "KURU (yazmak için --apply)"}`);
  if (!plan.length) { console.log("değişiklik yok"); return; }
  if (!yaz) return;

  for (const p of plan) {
    const { error } = p.tur === "guncelle"
      ? await db.from("questions").update(p.alanlar).eq("id", p.id).eq("user_id", p.user_id)
      : p.tur === "ekle"
        ? await db.from("questions").insert(p.alanlar)
        : await db.from("questions").delete().eq("id", p.id).eq("user_id", p.user_id);
    if (error) throw new Error(`${p.tur} ${p.user_id}#${p.order_num}: ${error.message}`);
  }
  console.log("tamam");
}

main().catch((err) => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
