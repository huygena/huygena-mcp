/**
 * Read-only lookups in open science databases, for the research side of Huygena:
 * - PubChem (NCBI) computed properties, checked against Lipinski's rule of five and Veber's rules.
 * - AlphaFold DB (Google DeepMind and EMBL-EBI) predicted structures, found by UniProt accession or gene.
 * Nothing here runs a model. Values are what those databases publish.
 */
import type { FetchLike } from "huygena-intake";

export class ScienceError extends Error {
  constructor(
    message: string,
    readonly status: "not_found" | "bad_input" | "upstream" = "upstream",
  ) {
    super(message);
  }
}

type Get = (url: string) => Promise<Response>;

function getter(fetchImpl: FetchLike | undefined, userAgent: string): Get {
  const f = (fetchImpl ?? fetch) as typeof fetch;
  return (url) => f(url, { headers: { "User-Agent": userAgent, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
}

// ---------- drug-likeness (PubChem) ----------

export type Rule = { rule: string; limit: string; value: number | null; pass: boolean | null };

export type DrugLikeness = {
  query: string;
  matchedBy: "cid" | "name" | "smiles";
  cid: number;
  name: string;
  formula: string | null;
  smiles: string | null;
  iupac: string | null;
  properties: { molecularWeight: number | null; xlogp: number | null; hBondDonors: number | null; hBondAcceptors: number | null; tpsa: number | null; rotatableBonds: number | null };
  lipinski: { rules: Rule[]; violations: number; pass: boolean };
  veber: { rules: Rule[]; pass: boolean };
  source: { name: "PubChem"; url: string };
};

const PROPS = "Title,MolecularFormula,MolecularWeight,XLogP,HBondDonorCount,HBondAcceptorCount,TPSA,RotatableBondCount,SMILES,IUPACName";
const PUG = "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound";

const num = (v: unknown): number | null => (v === undefined || v === null || v === "" || Number.isNaN(Number(v)) ? null : Number(v));

function rule(name: string, limit: string, value: number | null, max: number): Rule {
  return { rule: name, limit, value, pass: value === null ? null : value <= max };
}

/** SMILES has characters a compound name never has, or starts like one. */
export function looksLikeSmiles(q: string): boolean {
  if (/\s/.test(q)) return false;
  return /[=#@\\/[\]()]/.test(q) || /^(?:Cl|Br|[BCNOPSFI])+$/.test(q);
}

export function drugLikenessFrom(p: Record<string, unknown>, query: string, matchedBy: DrugLikeness["matchedBy"]): DrugLikeness {
  const props = {
    molecularWeight: num(p.MolecularWeight),
    xlogp: num(p.XLogP),
    hBondDonors: num(p.HBondDonorCount),
    hBondAcceptors: num(p.HBondAcceptorCount),
    tpsa: num(p.TPSA),
    rotatableBonds: num(p.RotatableBondCount),
  };
  const lip = [
    rule("Molecular weight", "≤ 500 Da", props.molecularWeight, 500),
    rule("XLogP", "≤ 5", props.xlogp, 5),
    rule("H-bond donors", "≤ 5", props.hBondDonors, 5),
    rule("H-bond acceptors", "≤ 10", props.hBondAcceptors, 10),
  ];
  const veb = [rule("Rotatable bonds", "≤ 10", props.rotatableBonds, 10), rule("Polar surface area", "≤ 140 Å²", props.tpsa, 140)];
  const violations = lip.filter((r) => r.pass === false).length;
  const cid = Number(p.CID);
  return {
    query,
    matchedBy,
    cid,
    name: String(p.Title ?? `CID ${cid}`),
    formula: (p.MolecularFormula as string) ?? null,
    smiles: (p.SMILES as string) ?? null,
    iupac: (p.IUPACName as string) ?? null,
    properties: props,
    lipinski: { rules: lip, violations, pass: violations <= 1 },
    veber: { rules: veb, pass: veb.every((r) => r.pass !== false) },
    source: { name: "PubChem", url: `https://pubchem.ncbi.nlm.nih.gov/compound/${cid}` },
  };
}

/** Look a compound up by PubChem CID, name or SMILES, and check it against Lipinski and Veber. */
export async function drugLikeness(query: string, opts: { fetch?: FetchLike; userAgent: string }): Promise<DrugLikeness> {
  const q = query.trim().replace(/^cid[:\s]*/i, (m) => (/^\d/.test(query.trim().slice(m.length)) ? "" : m));
  if (!q || q.length > 1000) throw new ScienceError("Give a compound name, a PubChem CID or a SMILES string.", "bad_input");
  const get = getter(opts.fetch, opts.userAgent);
  const tries: [DrugLikeness["matchedBy"], string][] = /^\d{1,12}$/.test(q)
    ? [["cid", `${PUG}/cid/${q}/property/${PROPS}/JSON`]]
    : looksLikeSmiles(q)
      ? [["smiles", `${PUG}/smiles/property/${PROPS}/JSON?smiles=${encodeURIComponent(q)}`], ["name", `${PUG}/name/${encodeURIComponent(q)}/property/${PROPS}/JSON`]]
      : [["name", `${PUG}/name/${encodeURIComponent(q)}/property/${PROPS}/JSON`], ["smiles", `${PUG}/smiles/property/${PROPS}/JSON?smiles=${encodeURIComponent(q)}`]];
  let upstream = false;
  for (const [by, url] of tries) {
    let r: Response;
    try {
      r = await get(url);
    } catch {
      upstream = true;
      continue;
    }
    if (r.status === 404 || r.status === 400) continue;
    if (!r.ok) {
      upstream = true;
      continue;
    }
    const j = (await r.json()) as { PropertyTable?: { Properties?: Record<string, unknown>[] } };
    const p = j.PropertyTable?.Properties?.[0];
    if (p?.CID) return drugLikenessFrom(p, query.trim(), by);
  }
  if (upstream) throw new ScienceError("PubChem did not answer. Try again in a minute.", "upstream");
  throw new ScienceError(`PubChem has no compound for "${query.trim()}".`, "not_found");
}

// ---------- structures (AlphaFold DB) ----------

export type Structure = {
  query: string;
  accession: string;
  entryId: string;
  gene: string | null;
  protein: string | null;
  organism: string | null;
  length: number;
  modelVersion: number | null;
  modelCreated: string | null;
  meanPlddt: number | null;
  /** Share of residues in each pLDDT band: very high > 90, confident 70–90, low 50–70, very low < 50. */
  bands: { veryHigh: number; confident: number; low: number; veryLow: number } | null;
  /** Runs of 10+ residues with pLDDT < 50: likely disordered or not predicted well. */
  lowConfidenceRegions: { start: number; end: number }[];
  /** Per-residue pLDDT when the confidence file could be read. */
  plddt: number[] | null;
  files: { pdb: string | null; cif: string | null; pae: string | null };
  page: string;
  source: { name: "AlphaFold DB"; tool: string | null };
};

const ACCESSION = /^(?:[OPQ][0-9][A-Z0-9]{3}[0-9]|[A-NR-Z][0-9](?:[A-Z][A-Z0-9]{2}[0-9]){1,2})$/;

export function isUniprotAccession(s: string): boolean {
  return ACCESSION.test(s);
}

export function lowRegions(plddt: number[], below = 50, minLen = 10): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let s = -1;
  plddt.forEach((v, i) => {
    if (v < below) {
      if (s < 0) s = i;
    } else if (s >= 0) {
      if (i - s >= minLen) out.push({ start: s + 1, end: i });
      s = -1;
    }
  });
  if (s >= 0 && plddt.length - s >= minLen) out.push({ start: s + 1, end: plddt.length });
  return out;
}

/** Find the predicted structure for a UniProt accession, or for a gene symbol (human by default). */
export async function structure(query: string, opts: { fetch?: FetchLike; userAgent: string; organism?: number }): Promise<Structure> {
  const q = query.trim().replace(/^uniprot:/i, "");
  if (!q || q.length > 60 || !/^[A-Za-z0-9._-]+$/.test(q)) throw new ScienceError("Give a UniProt accession (P00533) or a gene symbol (EGFR).", "bad_input");
  const get = getter(opts.fetch, opts.userAgent);
  let accession = q.toUpperCase();
  if (!isUniprotAccession(accession)) {
    const org = opts.organism ?? 9606;
    const url = `https://rest.uniprot.org/uniprotkb/search?query=${encodeURIComponent(`gene_exact:${q} AND organism_id:${org} AND reviewed:true`)}&fields=accession&format=json&size=1`;
    const r = await get(url).catch(() => null);
    if (!r?.ok) throw new ScienceError("UniProt did not answer. Try again in a minute.", "upstream");
    const j = (await r.json()) as { results?: { primaryAccession: string }[] };
    const hit = j.results?.[0]?.primaryAccession;
    if (!hit) throw new ScienceError(`UniProt has no reviewed entry for gene "${q}" in organism ${org}.`, "not_found");
    accession = hit;
  }
  const r = await get(`https://alphafold.ebi.ac.uk/api/prediction/${accession}`).catch(() => null);
  if (!r) throw new ScienceError("AlphaFold DB did not answer. Try again in a minute.", "upstream");
  if (r.status === 404 || r.status === 400) throw new ScienceError(`AlphaFold DB has no model for ${accession}.`, "not_found");
  if (!r.ok) throw new ScienceError("AlphaFold DB did not answer. Try again in a minute.", "upstream");
  const list = (await r.json()) as Record<string, unknown>[];
  const e = list.find((x) => String(x.entryId ?? "").endsWith("-F1")) ?? list[0];
  if (!e) throw new ScienceError(`AlphaFold DB has no model for ${accession}.`, "not_found");

  let plddt: number[] | null = null;
  if (typeof e.plddtDocUrl === "string") {
    const c = await get(e.plddtDocUrl).catch(() => null);
    if (c?.ok) {
      const j = (await c.json().catch(() => null)) as { confidenceScore?: number[] } | null;
      if (Array.isArray(j?.confidenceScore)) plddt = j.confidenceScore.map(Number);
    }
  }
  const frac = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : null);
  const vh = frac("fractionPlddtVeryHigh");
  const length = Number(e.uniprotEnd ?? e.sequenceEnd ?? plddt?.length ?? 0) - Number(e.uniprotStart ?? e.sequenceStart ?? 1) + 1;
  return {
    query: query.trim(),
    accession: String(e.uniprotAccession ?? accession),
    entryId: String(e.entryId ?? e.modelEntityId ?? ""),
    gene: (e.gene as string) ?? null,
    protein: (e.uniprotDescription as string) ?? null,
    organism: (e.organismScientificName as string) ?? null,
    length,
    modelVersion: num(e.latestVersion),
    modelCreated: typeof e.modelCreatedDate === "string" ? e.modelCreatedDate.slice(0, 10) : null,
    meanPlddt: num(e.globalMetricValue),
    bands: vh === null ? null : { veryHigh: vh, confident: frac("fractionPlddtConfident") ?? 0, low: frac("fractionPlddtLow") ?? 0, veryLow: frac("fractionPlddtVeryLow") ?? 0 },
    lowConfidenceRegions: plddt ? lowRegions(plddt) : [],
    plddt,
    files: { pdb: (e.pdbUrl as string) ?? null, cif: (e.cifUrl as string) ?? null, pae: (e.paeImageUrl as string) ?? null },
    page: `https://alphafold.ebi.ac.uk/entry/${String(e.uniprotAccession ?? accession)}`,
    source: { name: "AlphaFold DB", tool: (e.toolUsed as string) ?? null },
  };
}
