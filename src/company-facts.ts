// What one site shows of the company data the other site saved (ADR 0008 § 4a), as lines to read in a panel: the grants
// company data on the tenders panel, the tenders profile's company on the grants panel. Read-only on both.
import type { Company } from "./grants/service.ts";
import { type Dossier, type Profile, PROVINCES } from "./profile.ts";

export interface Fact { label: string; values: string[] }

const LABELS: Record<string, string> = { forma_prawna: "Forma prawna", pkd: "Czym firma się zajmuje (PKD)", rok_zalozenia: "Rok założenia", zatrudnienie: "Zatrudnienie (pełne etaty)",
  obrot_pln: "Obrót w ostatnim roku", suma_bilansowa_pln: "Suma bilansowa", powiazania: "Powiązania z innymi firmami", pomoc_de_minimis: "Dotychczasowa pomoc de minimis",
  plany: "Plany", fakty: "Fakty do wniosków" };
const pln = (n: number) => `${n.toLocaleString("pl-PL")} zł`;
type Plan = NonNullable<Company["plany"]>[number];
const plan = (p: Plan) => [p.co, p.po_co && `po co: ${p.po_co}`, p.koszt_pln !== undefined && `koszt ok. ${pln(p.koszt_pln)}`, p.wklad_wlasny_pln !== undefined && `własne pieniądze: ${pln(p.wklad_wlasny_pln)}`,
  p.wojewodztwo && `województwo ${p.wojewodztwo}`, p.start && `start: ${p.start}`, p.juz_zamowione && "coś już zamówiono albo zapłacono"].filter(Boolean).join("; ");

/** The saved grants company data as lines to read, in the order of `LABELS`. */
export const grantFacts = (doc: Company): Fact[] =>
  Object.entries(LABELS).filter(([key]) => key in doc).map(([key, label]) => {
    const v = doc[key as keyof Company]!;
    const values = key === "plany" ? (v as Plan[]).map(plan) : Array.isArray(v) ? (v as string[]) : [typeof v === "number" && key.endsWith("_pln") ? pln(v) : String(v)];
    return { label, values };
  }).filter((f) => f.values.length);

/** What the tenders site knows of the company („Twoja firma”'s name and the profile's company and provinces) as lines. */
export const tendersFacts = (profile: Profile | undefined, dossier: Dossier | undefined): Fact[] => {
  const c = profile?.company;
  const rows: [string, (string | undefined)[]][] = [
    ["Firma", [dossier?.firma?.nazwa]],
    ["Czym firma się zajmuje", [c?.executor]],
    ["Co firma umie najlepiej", [c?.competences]],
    ["Czego firma szuka w przetargach", [c?.interests]],
    ["Referencje", c?.references ?? []],
    ["Gdzie firma pracuje", [profile?.region?.provinces?.map((p) => PROVINCES[p]).join(", ")]],
  ];
  return rows.map(([label, vs]) => ({ label, values: vs.filter((v): v is string => Boolean(v)) })).filter((f) => f.values.length);
};
