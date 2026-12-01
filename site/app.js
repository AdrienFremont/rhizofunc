// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Regents of the University of California
/* RhizoFunc — static atlas front end.
 * Vanilla JS, no build step, no dependencies.
 *
 * Data is prebuilt by scripts/build_atlas.py into data/. The only network
 * calls at runtime are to PubChem, and only when a search misses the atlas.
 */

// Setup ==========================================
const CONFIG = {
  repo: "AdrienFremont/rhizofunc",
  issueTemplate: "compound-request.yml",
  issueLabel: "compound-request",
  // Zenodo DOI of this release, shown in About / Citing.
  doi: "10.5281/zenodo.24730061",
};

const PUBCHEM = "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound";
const MAX_RESULTS = 40;

// Fixed order matches the `d` (detected_in) index field in data/index.json,
// which build_atlas.py's species_order() numbers: each registered dataset's
// species in registry order. v1.0-beta registers 2023_HYCV alone, so this is its eight
// cover crops, in the order data/projects.yaml lists them. Closed 8-value
// vocabulary, hardcoded here the same way site/batch.js hardcodes L1_COLORS
// rather than deriving it from a data file.
// APPENDING to this list is safe; REORDERING it silently rewrites every `d`
// lookup, because `d` stores positions, not names.
// `group` is a plant functional group, used for the Species tab so species sort
// by what kind of plant they are: the usual cover-crop groups, with grasses
// split by photosynthetic pathway (Triticum and Secale are C3, Sorghum and
// Setaria C4).
const SPECIES = [
  { name: "Pisum sativum", slug: "pisum-sativum", abbr: "P. sativum", bg: "#eaf4ec", ink: "#2d6a3e", group: "Legumes" },
  { name: "Trifolium incarnatum", slug: "trifolium-incarnatum", abbr: "T. incarnatum", bg: "#f7e9ea", ink: "#8a3540", group: "Legumes" },
  { name: "Brassica napus", slug: "brassica-napus", abbr: "B. napus", bg: "#f0ecf7", ink: "#5b4a8a", group: "Brassicas" },
  { name: "Sinapis alba", slug: "sinapis-alba", abbr: "S. alba", bg: "#faf3df", ink: "#8a6a12", group: "Brassicas" },
  { name: "Triticum aestivum", slug: "triticum-aestivum", abbr: "T. aestivum", bg: "#f5ecd9", ink: "#8a6a30", group: "C3 grasses" },
  { name: "Secale cereale", slug: "secale-cereale", abbr: "S. cereale", bg: "#eee6da", ink: "#6b5a3f", group: "C3 grasses" },
  { name: "Sorghum bicolor x S. bicolor var. sudanense", slug: "sorghum-bicolor", abbr: "S. bicolor", bg: "#f7ece3", ink: "#8a5a2f", group: "C4 grasses" },
  { name: "Setaria italica", slug: "setaria-italica", abbr: "S. italica", bg: "#eef2df", ink: "#5c6b2f", group: "C4 grasses" },
];
const SPECIES_GROUPS = ["Legumes", "Brassicas", "C3 grasses", "C4 grasses"];
SPECIES.forEach((s, i) => { s.i = i; });
const SPECIES_BY_SLUG = Object.fromEntries(SPECIES.map((s) => [s.slug, s]));
const SPECIES_BY_NAME = Object.fromEntries(SPECIES.map((s) => [s.name, s]));

/**
 * The atlas_meta.json records of every dataset that sampled one species, so a
 * species page can name the experiment its detections came from. Read from the
 * data rather than hardcoded in SPECIES, since the dataset record carries the
 * description and modes the page prints.
 *
 * Empty for an atlas built before `datasets` was written; callers then just
 * omit the provenance line.
 */
const speciesDatasets = (sp) =>
  (state.meta.datasets || []).filter((d) => (d.species || []).includes(sp.name));

const state = { index: [], meta: {}, taxonomy: null, queue: {}, ready: false };

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
const norm = (s) => String(s || "").toLowerCase().trim();
const esc = (s) => String(s == null ? "" : s);
// Thousands separators for the counts in About. Falls back to "—" rather than
// printing "undefined" if an older atlas_meta.json lacks a field.
const num = (n) => (typeof n === "number" ? n.toLocaleString() : "—");

// Boot ==========================================
async function boot() {
  try {
    const [index, meta, taxonomy, queue] = await Promise.all([
      fetch("data/index.json").then((r) => r.json()),
      fetch("data/atlas_meta.json").then((r) => r.json()),
      fetch("data/taxonomy.json").then((r) => r.json()),
      fetch("data/queue.json").then((r) => r.json()).catch(() => ({ requests: [] })),
    ]);
    state.index = index;
    state.meta = meta;
    state.taxonomy = taxonomy;
    // canonical-name -> request record, for "already requested" checks
    state.queue = Object.fromEntries(
      (queue.requests || []).map((r) => [norm(r.name), r])
    );
    state.ready = true;
  } catch (err) {
    $("#view").innerHTML =
      '<p class="empty">Could not load the atlas data. If you are running this ' +
      'locally, serve the folder over HTTP (<code>python3 -m http.server</code>) ' +
      "rather than opening the file directly.</p>";
    console.error(err);
    return;
  }

  $("#repo-link").href = `https://github.com/${CONFIG.repo}`;
  $("#footer-meta").textContent =
    (state.meta.release ? `RhizoFunc ${state.meta.release} · ` : "") +
    `${num(state.meta.n_compounds)} compounds · ${num(state.meta.n_with_function)} with an ` +
    `assigned function · taxonomy ${state.meta.taxonomy_version} · ${state.meta.model} · ` +
    // Non-breaking hyphens: a long footer must wrap between items, not inside the date.
    `built ${String(state.meta.generated).replace(/-/g, "‑")}`;

  window.addEventListener("hashchange", route);
  route();
}

// Router ==========================================
/**
 * Where a compound card's back link should point.
 *
 * Cards are reached from several places, and the batch results are the one you
 * cannot recover by searching again — the upload lives in memory only. So the
 * last non-card route is remembered and the card returns you there. Kept in a
 * variable rather than the URL on purpose: after a reload the batch state is
 * gone anyway, and the card correctly falls back to Search.
 */
const CARD_ORIGINS = {
  batch: { path: "#/batch", label: "← Batch results" },
  atlas: { path: "#/atlas", label: "← Atlas" },
};
const DEFAULT_ORIGIN = { path: "#/", label: "← Search" };
let cardOrigin = DEFAULT_ORIGIN;

function route() {
  const hash = location.hash.replace(/^#\/?/, "");
  const [view, ...rest] = hash.split("/");
  const arg = decodeURIComponent(rest.join("/") || "");

  // Lets CSS widen the container for the batch view, which needs room for the
  // chart and its side panel. Set here so every route resets it.
  document.body.dataset.route = view === "q" ? "search" : (view || "search");

  if (view === "c" && arg) return renderCard(arg);

  // Reached only by non-card routes, so a card keeps whatever origin was set
  // by the view that led to it.
  cardOrigin = CARD_ORIGINS[view] || DEFAULT_ORIGIN;

  if (view === "browse") return renderBrowse();
  if (view === "fn" && arg) return renderFunctionList(arg);
  if (view === "species") {
    if (!arg) return renderSpeciesIndex();
    const [slug, sub, l2] = arg.split("/");
    return sub === "fn" && l2 ? renderSpeciesFunctionList(slug, l2) : renderSpecies(slug);
  }
  if (view === "batch") return RhizoFunc.renderBatch($("#view"));
  if (view === "atlas") return RhizoFunc.renderAtlas($("#view"));
  if (view === "about") return renderAbout();
  // `#/q/<term>` opens the search with the term already typed in.
  return renderSearch(arg);
}

const go = (path) => { location.hash = path; };

// Search ==========================================
/**
 * Score one index entry against a normalised query.
 * Higher is better; 0 means no match. `why` explains the hit to the user.
 */
function scoreEntry(entry, q) {
  const name = norm(entry.n);

  // A bare number is a CID, and only a CID. Without this guard "323" also
  // substring-matches synonyms like "s6323", which is never what was meant.
  if (/^\d+$/.test(q)) {
    return entry.c === q ? [98, `PubChem CID ${entry.c}`] : [0, ""];
  }

  if (name === q) return [100, ""];
  if (entry.f && norm(entry.f) === q) return [80, `formula ${entry.f}`];
  if (name.startsWith(q)) return [75, ""];

  for (const syn of entry.y || []) {
    const s = norm(syn);
    if (s === q) return [70, `synonym: ${syn}`];
    if (s.startsWith(q)) return [55, `synonym: ${syn}`];
  }
  if (name.includes(q)) return [50, ""];
  for (const syn of entry.y || []) {
    if (norm(syn).includes(q)) return [35, `synonym: ${syn}`];
  }
  return [0, ""];
}

function search(query) {
  const q = norm(query);
  if (q.length < 2) return [];
  const hits = [];
  for (const entry of state.index) {
    const [score, why] = scoreEntry(entry, q);
    if (score > 0) hits.push({ entry, score, why });
  }
  hits.sort((a, b) => b.score - a.score || a.entry.n.localeCompare(b.entry.n));
  return hits;
}

/** Levenshtein distance, capped — only used for "did you mean" on a miss. */
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 3) return 99;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        last + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      last = tmp;
    }
  }
  return prev[b.length];
}

function didYouMean(query) {
  const q = norm(query);
  return state.index
    .map((entry) => ({ entry, d: editDistance(q, norm(entry.n)) }))
    .filter((x) => x.d <= 3)
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map((x) => x.entry);
}

// Views ==========================================
function renderSearch(initialQuery = "") {
  const view = $("#view");
  view.innerHTML = "";
  view.append($("#tpl-search").content.cloneNode(true));

  const nL2 = state.taxonomy.level_1.reduce((n, l1) => n + l1.children.length, 0);
  $("[data-slot=n_compounds]").textContent = state.meta.n_compounds.toLocaleString();
  $("[data-slot=n_l2]").textContent = nL2;
  // Literature-scale slots. Filled from atlas_meta.json, which the build writes
  // from the evidence table — never hard-coded, so the copy cannot drift from
  // the data the way a typed-in number would.
  for (const key of ["n_papers", "n_full_text_papers"]) {
    const slot = $(`[data-slot=${key}]`);
    if (slot) slot.textContent = (state.meta[key] || 0).toLocaleString();
  }

  const input = $("#q");
  const clear = $("#clear");
  const results = $("#results");

  let timer = null;
  const run = () => {
    const query = input.value.trim();
    clear.hidden = !query;
    if (!query) { results.innerHTML = ""; return; }
    renderResults(results, query);
  };

  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 140);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { clearTimeout(timer); run(); }
  });
  clear.addEventListener("click", () => { input.value = ""; run(); input.focus(); });

  view.querySelectorAll("[data-example]").forEach((btn) => {
    btn.addEventListener("click", () => {
      input.value = btn.dataset.example;
      run();
      input.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });

  if (initialQuery) { input.value = initialQuery; run(); }
  input.focus();
}

function renderResults(container, query) {
  const hits = search(query);
  container.innerHTML = "";

  if (!hits.length) return renderMiss(container, query);

  // A single decisive match jumps straight to the card.
  if (hits.length === 1 && hits[0].score >= 98) return go(`/c/${hits[0].entry.s}`);

  container.append(
    el("p", "result-meta",
      `${hits.length} match${hits.length === 1 ? "" : "es"}` +
      (hits.length > MAX_RESULTS ? ` — showing the first ${MAX_RESULTS}` : ""))
  );

  for (const { entry, why } of hits.slice(0, MAX_RESULTS)) {
    container.append(hitRow(entry, why));
  }

  // Even with hits, offer the request path — the query may be a different molecule.
  const foot = el("p", "result-meta");
  foot.style.marginTop = "16px";
  foot.append(document.createTextNode("Not what you were looking for? "));
  const link = el("button", "linkish", "Check PubChem and request it");
  link.addEventListener("click", () => renderMiss(container, query, true));
  foot.append(link);
  container.append(foot);
}

function hitRow(entry, why) {
  const a = el("a", isLowConfidence(entry) ? "hit is-low" : "hit");
  a.href = `#/c/${entry.s}`;

  const top = el("div", "hit-top");
  top.append(el("span", "hit-name", entry.n));
  if (entry.f) top.append(el("span", "hit-formula", entry.f));
  if (entry.t === "has_function") {
    top.append(badge(entry.q));
  } else {
    top.append(el("span", "badge none", "no function found"));
  }
  a.append(top);

  if (entry.t === "has_function") {
    const fn = el("div", "hit-fn");
    fn.append(el("strong", null, entry.l2));
    fn.append(document.createTextNode(` · ${entry.l1}`));
    a.append(fn);
  } else {
    a.append(el("div", "hit-fn", "Assessed — no rhizosphere function evidence found"));
  }
  if (why) a.append(el("div", "hit-why", `matched on ${why}`));
  return a;
}

function badge(confidence) {
  const level = norm(confidence) || "none";
  return el("span", `badge ${level}`, `${confidence || "—"} confidence`);
}

/**
 * A call worth visually flagging as shaky.
 *
 * Only applies to compounds that were ASSIGNED a function on Low confidence —
 * that is the case where the card could be over-read as settled fact. The
 * assessed-negative cards carry their own explicit framing, and there are 4,639
 * of them against 892 assignments, so tinting those too would drown the signal.
 */
function isLowConfidence(record) {
  const status = record.status || record.t;
  const confidence = record.confidence ?? record.q;
  return status === "has_function" && norm(confidence) === "low";
}

// Compound card ------------------------------------------------------
async function renderCard(slug) {
  const view = $("#view");
  view.innerHTML = '<p class="loading">Loading compound…</p>';

  let card;
  try {
    card = await fetch(`data/compounds/${encodeURIComponent(slug)}.json`).then((r) => {
      if (!r.ok) throw new Error("not found");
      return r.json();
    });
  } catch {
    view.innerHTML =
      `<a class="back" href="${cardOrigin.path}">${esc(cardOrigin.label)}</a>` +
      '<div class="empty"><h2>Compound not found</h2>' +
      "<p>That link may be out of date. Try searching for it instead.</p></div>";
    return;
  }

  view.innerHTML = "";
  const back = el("a", "back", cardOrigin.label);
  back.href = cardOrigin.path;
  view.append(back);

  const article = el("article", isLowConfidence(card) ? "card is-low" : "card");

  // ── Head: structure + identity ──
  const head = el("div", "card-head");
  const structure = el("div", "structure");
  if (card.cid) {
    const img = el("img");
    img.src = `${PUBCHEM}/cid/${card.cid}/PNG`;
    img.alt = `Chemical structure of ${card.name}`;
    img.loading = "lazy";
    img.onerror = () => {
      structure.innerHTML = "";
      structure.append(el("div", "placeholder", "structure unavailable"));
    };
    structure.append(img);
  } else {
    structure.append(el("div", "placeholder", "no PubChem CID"));
  }
  head.append(structure);

  const ident = el("div", "card-ident");
  ident.append(el("h1", null, card.name));

  const idBits = [];
  if (card.formula) idBits.push(`<code>${esc(card.formula)}</code>`);
  if (card.cid) {
    idBits.push(
      `PubChem <a href="https://pubchem.ncbi.nlm.nih.gov/compound/${esc(card.cid)}" ` +
      `target="_blank" rel="noopener">CID ${esc(card.cid)}</a>`
    );
  }
  if (idBits.length) {
    const row = el("div", "ident-row");
    row.innerHTML = idBits.join(" · ");
    ident.append(row);
  }

  const chemTaxon = [card.superclass, card.chem_class, card.pathway].filter(Boolean);
  if (chemTaxon.length) ident.append(el("div", "ident-row", chemTaxon.join(" › ")));
  if (card.detected_in?.length) {
    const row = el("div", "ident-row species-row");
    row.append(document.createTextNode("Detected in the rhizosphere of "));
    for (const name of card.detected_in) row.append(speciesChip(name));
    ident.append(row);
  }
  if (card.synonyms?.length) {
    ident.append(el("div", "synonyms", `Also known as: ${card.synonyms.join(" · ")}`));
  }
  head.append(ident);
  article.append(head);

  // ── Body ──
  const body = el("div", "card-body");

  const fnSection = el("section", "section");
  fnSection.append(el("h2", null, "Rhizosphere function"));
  if (card.status === "has_function") {
    // The function is the headline of the card: L1 as a small mono eyebrow,
    // L2 large with a highlighter. The taxonomy's long prose definition is
    // deliberately not shown here — it buries the call it is meant to support.
    const block = el("div", "fn-block");
    block.append(el("div", "fn-l1", card.function_l1));

    const primary = el("p", "fn-primary");
    primary.append(el("span", "mark", card.function_l2));
    block.append(primary);

    if (isLowConfidence(card)) {
      const note = el("div", "low-note");
      note.innerHTML =
        "<strong>Low confidence.</strong> Little or no compound-specific literature " +
        "supported this call — it rests largely on chemical class inference. Treat it " +
        "as a hypothesis and check the references below before relying on it.";
      block.append(note);
    }

    if (card.function_l2_secondary) {
      const sec = el("div", "fn-secondary");
      sec.innerHTML =
        `<strong>Secondary:</strong> ${esc(card.function_l2_secondary)}` +
        (card.function_l1_secondary
          ? ` <span style="color:var(--ink-3)">· ${esc(card.function_l1_secondary)}</span>`
          : "");
      block.append(sec);
    }
    fnSection.append(block);
  } else {
    const none = el("div", "callout muted");
    none.innerHTML =
      "<strong>Assessed — no rhizosphere function evidence found.</strong><br>" +
      "This compound was searched against the literature and no evidence linked it " +
      "to a documented rhizosphere process. That is a result, not a gap.";
    fnSection.append(none);
  }
  body.append(fnSection);

  if (card.justification) {
    const s = el("section", "section");
    s.append(el("h2", null, "Justification"));
    s.append(el("div", "callout", card.justification));
    body.append(s);
  }

  if (card.evidence_summary) {
    const s = el("section", "section");
    s.append(el("h2", null, "Evidence summary"));
    s.append(el("p", null, card.evidence_summary));
    body.append(s);
  }

  // ── Assessment metadata ──
  const metaSection = el("section", "section");
  metaSection.append(el("h2", null, "Assessment"));
  const grid = el("dl", "meta-grid");
  const metaPairs = [
    ["Confidence", card.confidence || "—"],
    ["Evidence basis", card.evidence_basis || "—"],
    ["References used", String(card.n_references)],
    ["Taxonomy fit", card.taxonomy_fit || "—"],
  ];
  if (card.confidence_capped) metaPairs.push(["Confidence capped", card.confidence_capped]);
  if (card.unmatched_function) metaPairs.push(["Unmatched function", card.unmatched_function]);
  for (const [label, value] of metaPairs) {
    const cell = el("div");
    cell.append(el("dt", null, label));
    cell.append(el("dd", null, value));
    grid.append(cell);
  }
  metaSection.append(grid);
  body.append(metaSection);

  // ── References ──
  const refSection = el("section", "section");
  refSection.append(el("h2", null, `References (${card.references.length})`));
  if (!card.references.length) {
    refSection.append(
      el("p", "hit-why",
        "No compound-specific literature was retrieved. Any function above rests on " +
        "chemical inference rather than direct evidence — treat it accordingly.")
    );
  } else {
    for (const ref of card.references) refSection.append(refRow(ref));
  }
  body.append(refSection);

  article.append(body);
  view.append(article);

  const prov = el("p", "result-meta");
  prov.style.marginTop = "14px";
  prov.textContent =
    `Assessed with ${state.meta.model} against taxonomy ${state.meta.taxonomy_version}. ` +
    `Atlas built ${state.meta.generated}. Verify against the references before citing.`;
  view.append(prov);

  document.title = `${card.name} — RhizoFunc`;
}

/** A species chip in that species' colours, linking to its page. */
function speciesChip(name) {
  const sp = SPECIES_BY_NAME[name];
  const chip = el("a", "species-chip");
  if (sp) {
    chip.href = `#/species/${sp.slug}`;
    chip.title = sp.name;
    chip.style.background = sp.bg;
    chip.style.color = sp.ink;
    chip.innerHTML = `<em>${esc(sp.abbr)}</em>`;
  } else {
    chip.textContent = name;
  }
  return chip;
}

function refRow(ref) {
  const row = el("div", "ref");

  // The evidence summary above cites references by number ("Ref 4, 6, 8").
  // This is the classifier's own numbering carried through from the run, not
  // the row's position — the two are not the same, so never substitute an index.
  if (ref.n) {
    row.append(el("div", "ref-num", String(ref.n)));
    row.id = `ref-${ref.n}`;
  }

  const title = el("div", "ref-title");
  if (ref.doi) {
    const link = el("a", null, ref.title || "(untitled)");
    link.href = `https://doi.org/${ref.doi}`;
    link.target = "_blank";
    link.rel = "noopener";
    title.append(link);
  } else if (ref.pmid) {
    const link = el("a", null, ref.title || "(untitled)");
    link.href = `https://pubmed.ncbi.nlm.nih.gov/${ref.pmid}/`;
    link.target = "_blank";
    link.rel = "noopener";
    title.append(link);
  } else {
    title.textContent = ref.title || "(untitled)";
  }
  row.append(title);

  const bits = [ref.authors, ref.journal, ref.year].filter(Boolean).join(" · ");
  const src = el("div", "ref-src");
  src.textContent = bits;
  if (ref.citations) src.textContent += ` · cited ${ref.citations}×`;
  if (ref.tier) src.append(el("span", "tier", `  [tier ${ref.tier}]`));
  row.append(src);

  if (ref.finding) {
    row.append(withItalics(el("div", "ref-finding"), ref.finding.replace(/^\*\s*/gm, "").trim()));
  }
  return row;
}

/**
 * Fill `node` with `text`, turning markdown *italics* (species names, mostly)
 * into <em>. Built from text nodes, never innerHTML, so a finding cannot inject
 * markup. A lone or unmatched asterisk stays as typed.
 */
function withItalics(node, text) {
  const re = /(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index + m[1].length;
    node.append(document.createTextNode(text.slice(last, start)), el("em", null, m[2]));
    last = start + m[2].length + 2;
  }
  node.append(document.createTextNode(text.slice(last)));
  return node;
}

// Browse -------------------------------------------------------------
function renderBrowse() {
  const view = $("#view");
  view.innerHTML = "";
  const back = el("a", "back", "← Search");
  back.href = "#/";
  view.append(back);

  const counts = {};
  for (const entry of state.index) {
    if (entry.t === "has_function" && entry.l2) counts[entry.l2] = (counts[entry.l2] || 0) + 1;
  }

  const intro = el("div", "prose");
  intro.innerHTML =
    "<h1>Browse by function</h1><p>The functional taxonomy has " +
    `${state.taxonomy.level_1.length} top-level classes. Counts show how many of the ` +
    `${state.meta.n_with_function} assigned compounds fall in each category.</p>`;
  view.append(intro);

  for (const l1 of state.taxonomy.level_1) {
    const total = l1.children.reduce((n, c) => n + (counts[c.name] || 0), 0);
    const block = el("section", "browse-l1");
    const heading = el("h2", null, l1.name);
    heading.append(el("span", "count", `  ${total} compound${total === 1 ? "" : "s"}`));
    block.append(heading);

    for (const child of l1.children) {
      const n = counts[child.name] || 0;
      const row = el("a", "browse-l2");
      row.href = n ? `#/fn/${encodeURIComponent(child.name)}` : "#/browse";
      if (!n) { row.style.opacity = "0.55"; row.removeAttribute("href"); }
      const left = el("div");
      left.append(el("div", "l2-name", child.name));
      row.append(left);
      row.append(el("span", "l2-count", String(n)));
      block.append(row);
    }
    view.append(block);
  }
  document.title = "Browse — RhizoFunc";
}

function renderFunctionList(l2name) {
  const view = $("#view");
  view.innerHTML = "";
  const back = el("a", "back", "← Functions");
  back.href = "#/browse";
  view.append(back);

  // `has_function` is part of the membership test, not just a display detail:
  // 137 assessed-negative compounds carry an l1/l2 from the category they were
  // assessed against, so filtering on l2 alone lists compounds the category
  // count (which does check the status) never included.
  const matches = state.index.filter((e) => e.t === "has_function" && e.l2 === l2name);
  const head = el("div", "prose");
  head.innerHTML =
    `<h1>${esc(l2name)}</h1>` +
    `<p class="result-meta">${matches.length} compound${matches.length === 1 ? "" : "s"}</p>`;
  view.append(head);

  const order = { High: 0, Medium: 1, Low: 2 };
  matches.sort((a, b) => (order[a.q] ?? 3) - (order[b.q] ?? 3) || a.n.localeCompare(b.n));
  for (const entry of matches) view.append(hitRow(entry, ""));
  document.title = `${l2name} — RhizoFunc`;
}

// Species pages — same layout as Browse/renderFunctionList above, scoped to
// one species via the `d` (detected_in index) field on each index entry.
function renderSpeciesIndex() {
  const view = $("#view");
  view.innerHTML = "";
  const back = el("a", "back", "← Search");
  back.href = "#/";
  view.append(back);

  const datasets = state.meta.datasets || [];
  const intro = el("div", "prose");
  intro.innerHTML =
    "<h1>Browse by species</h1><p>Compounds detected in the rhizosphere of each of the " +
    `${SPECIES.length} species screened` +
    (datasets.length > 1
      ? ` across ${datasets.length} experiments, grouped by plant functional group rather than by experiment`
      : datasets.length === 1
        ? ` in <code>${esc(datasets[0].id)}</code> (${esc(datasets[0].description)}), grouped by plant functional group`
        : ", grouped by plant functional group") +
    ". Counts show how many compounds have been detected in each.</p>";
  view.append(intro);

  for (const group of SPECIES_GROUPS) {
    const members = SPECIES.filter((s) => s.group === group);
    const memberIdxs = members.map((s) => s.i);
    const groupTotal = state.index.filter((e) => e.d?.some((i) => memberIdxs.includes(i))).length;

    const block = el("section", "browse-l1");
    const heading = el("h2", null, group);
    heading.append(el("span", "count", `  ${groupTotal} compound${groupTotal === 1 ? "" : "s"}`));
    block.append(heading);

    for (const sp of members) {
      const n = state.index.filter((e) => e.d?.includes(sp.i)).length;
      const row = el("a", "browse-l2");
      row.href = `#/species/${sp.slug}`;
      const left = el("div");
      const nameEl = el("div", "l2-name");
      nameEl.innerHTML = `<em>${esc(sp.name)}</em>`;
      left.append(nameEl);
      // Names the experiments, so a functional group holding species from different
      // datasets does not read as one uniform screen. With a single dataset the
      // intro already names it, and repeating it on every row says nothing.
      const ids = speciesDatasets(sp).map((d) => d.id);
      if (ids.length && datasets.length > 1) left.append(el("div", "l2-sub", ids.join(" · ")));
      row.append(left);
      row.append(el("span", "l2-count", String(n)));
      block.append(row);
    }
    view.append(block);
  }
  document.title = "Species — RhizoFunc";
}

function renderSpecies(slug) {
  const view = $("#view");
  view.innerHTML = "";
  const back = el("a", "back", "← Search");
  back.href = "#/";
  view.append(back);

  const sp = SPECIES_BY_SLUG[slug];
  if (!sp) {
    view.append(el("p", "empty", "Unknown species."));
    document.title = "Species — RhizoFunc";
    return;
  }

  const entries = state.index.filter((e) => e.d?.includes(sp.i));
  const counts = {};
  for (const entry of entries) {
    if (entry.t === "has_function" && entry.l2) counts[entry.l2] = (counts[entry.l2] || 0) + 1;
  }
  const withFn = entries.filter((e) => e.t === "has_function").length;

  const intro = el("div", "prose");
  intro.innerHTML =
    `<h1>Detected in the rhizosphere of <em>${esc(sp.name)}</em></h1>` +
    `<p>${entries.length} compound${entries.length === 1 ? "" : "s"} detected here, ` +
    `${withFn} with an assigned function. Counts below show how many fall in each category.</p>` +
    speciesDatasets(sp).map((d) =>
      `<p class="result-meta">From <code>${esc(d.id)}</code> — ${esc(d.description)}` +
      (d.modes?.length ? ` · ${esc(d.modes.join(", "))}` : "") + "</p>").join("");
  view.append(intro);

  for (const l1 of state.taxonomy.level_1) {
    const total = l1.children.reduce((n, c) => n + (counts[c.name] || 0), 0);
    const block = el("section", "browse-l1");
    const heading = el("h2", null, l1.name);
    heading.append(el("span", "count", `  ${total} compound${total === 1 ? "" : "s"}`));
    block.append(heading);

    for (const child of l1.children) {
      const n = counts[child.name] || 0;
      const row = el("a", "browse-l2");
      row.href = n ? `#/species/${slug}/fn/${encodeURIComponent(child.name)}` : `#/species/${slug}`;
      if (!n) { row.style.opacity = "0.55"; row.removeAttribute("href"); }
      const left = el("div");
      left.append(el("div", "l2-name", child.name));
      row.append(left);
      row.append(el("span", "l2-count", String(n)));
      block.append(row);
    }
    view.append(block);
  }
  document.title = `${sp.name} — RhizoFunc`;
}

function renderSpeciesFunctionList(slug, l2name) {
  const view = $("#view");
  view.innerHTML = "";
  const sp = SPECIES_BY_SLUG[slug];
  const back = el("a", "back", sp ? `← ${sp.name}` : "← Search");
  back.href = sp ? `#/species/${slug}` : "#/";
  view.append(back);

  if (!sp) {
    view.append(el("p", "empty", "Unknown species."));
    document.title = "Species — RhizoFunc";
    return;
  }

  // Same membership test as renderFunctionList: an assessed-negative compound
  // keeps the l2 it was assessed against, and must not be listed under it.
  const matches = state.index.filter(
    (e) => e.t === "has_function" && e.d?.includes(sp.i) && e.l2 === l2name);
  const head = el("div", "prose");
  head.innerHTML =
    `<h1>${esc(l2name)}</h1>` +
    `<p class="result-meta">${matches.length} compound${matches.length === 1 ? "" : "s"} ` +
    `detected in the rhizosphere of <em>${esc(sp.name)}</em></p>`;
  view.append(head);

  const order = { High: 0, Medium: 1, Low: 2 };
  matches.sort((a, b) => (order[a.q] ?? 3) - (order[b.q] ?? 3) || a.n.localeCompare(b.n));
  for (const entry of matches) view.append(hitRow(entry, ""));
  document.title = `${l2name} · ${sp.name} — RhizoFunc`;
}

function renderAbout() {
  const view = $("#view");
  const nL2 = state.taxonomy.level_1.reduce((n, l1) => n + l1.children.length, 0);

  // One row per source experiment. Falls back to the flat `dataset` string an
  // atlas_meta.json written before the `datasets` array carries instead, so an
  // older build of the data still renders its provenance rather than nothing.
  const datasets = state.meta.datasets || [];
  const datasetsBlock = datasets.length
    ? "<table>" +
      datasets.map((d) => {
        const facts = [
          (d.modes || []).join(", "),
          d.species?.length ? `${d.species.length} species` : "",
          d.compartment,
        ].filter(Boolean).join(" · ");
        return `<tr><th><code>${esc(d.id)}</code></th><td>${esc(d.description)}` +
          (facts ? `<br><span class="hit-why">${esc(facts)}</span>` : "") + "</td></tr>";
      }).join("") +
      "</table>"
    : `<p>${esc(state.meta.dataset)}</p>`;

  view.innerHTML = `
    <a class="back" href="#/">← Search</a>
    <div class="prose">
      <h1>About RhizoFunc</h1>
      <p>RhizoFunc assigns ecological functions to rhizosphere metabolites. Each compound
      is searched against the published literature (PubMed, CrossRef, Scopus, plus a
      curated corpus of review full texts), the retrieved evidence is distilled, and a
      language model classifies the compound against a
      ${state.taxonomy.level_1.length}-class / ${nL2}-category functional taxonomy —
      citing the evidence it used.</p>

      <h2>What is in this release</h2>
      ${state.meta.release ? `<p>RhizoFunc ${esc(state.meta.release)} is an early release that accompanies
      the study that produced the 2023_HYCV dataset. A rebuilt version will follow with
      its own paper.</p>` : ""}
      <table>
        ${state.meta.release ? `<tr><th>Release</th><td>${esc(state.meta.release)}</td></tr>` : ""}
        <tr><th>Compounds assessed</th><td>${num(state.meta.n_compounds)}</td></tr>
        <tr><th>With an assigned function</th><td>${num(state.meta.n_with_function)}</td></tr>
        <tr><th>Assessed, no function found</th><td>${num(state.meta.n_assessed_no_function)}</td></tr>
        <tr><th>Species represented</th><td>${SPECIES.length}</td></tr>
        <tr><th>Taxonomy version</th><td>${esc(state.meta.taxonomy_version)}</td></tr>
        <tr><th>Model</th><td><code>${esc(state.meta.model)}</code></td></tr>
        <tr><th>Built</th><td>${esc(state.meta.generated)}</td></tr>
      </table>

      <h2>Where the compounds come from</h2>
      <p>Every compound was detected in the rhizosphere exudates of at least one of the
      eight cover crops of the experiment below: present in at least 80% of that species' replicates at
      either sampling timepoint. Compounds with only a tentative annotation
      (identification level 4) are left out. The species listed on a card are a
      <em>detection</em>: the compound was observed in that rhizosphere, not
      necessarily differentially abundant there.</p>
      ${datasetsBlock}

      <h2>The literature behind it</h2>
      <p>Every compound was searched across PubMed, CrossRef and Scopus, plus a curated
      corpus of review full texts.</p>
      <table>
        <tr><th>Distinct papers consulted</th><td>${num(state.meta.n_papers)}</td></tr>
        <tr><th>Read in full text</th><td>${num(state.meta.n_full_text_papers)}</td></tr>
        <tr><th>Compounds with cited evidence</th><td>${num(state.meta.n_compounds_with_evidence)}</td></tr>
      </table>

      <h2>How to read a card</h2>
      <p><strong>Confidence</strong> reflects how much direct evidence supported the call.
      <em>High</em> means compound-specific literature demonstrated the function in a root or
      soil context. <em>Low</em> often means the call rests on chemical class inference with
      little or no compound-specific literature — most assignments in this release are Low,
      and should be treated as hypotheses.</p>
      <p><strong>Evidence basis</strong> distinguishes <em>Direct</em> (the compound itself was
      studied) from <em>Inference</em> (reasoning from class or analogues).</p>
      <p><strong>Findings</strong> under each reference say what that paper reports about
      the compound. They are restated in a language model's own words from the evidence
      the classifier read, never quoted from the paper, so check the paper itself before
      relying on a detail.</p>
      <p>"Assessed — no function found" is a genuine negative: the search ran and turned up
      nothing linking the compound to a rhizosphere process. It is published so nobody
      repeats the search.</p>

      <h2>Limitations</h2>
      <p>Function calls are model-generated. They can be wrong, and they reflect what was
      retrievable, not what is true — absence of evidence is common for understudied
      metabolites. The references on every card are the point: use them.</p>

      <h2>Missing a compound?</h2>
      <p>Search for it. If PubChem recognises it, you can request classification in one
      click; requests are queued publicly as GitHub issues and run in batches against the
      full pipeline.</p>

      <h2>Citing</h2>
      <p>Please cite the underlying study and this release
      (${state.meta.release ? `${esc(state.meta.release)}, ` : ""}built ${esc(state.meta.generated)}), archived on Zenodo:
      <a href="https://doi.org/${esc(CONFIG.doi)}" target="_blank" rel="noopener">doi:${esc(CONFIG.doi)}</a>. Code and data:
      <a href="https://github.com/${esc(CONFIG.repo)}" target="_blank" rel="noopener">github.com/${esc(CONFIG.repo)}</a>.</p>

      <h2>License and reuse</h2>
      <p>RhizoFunc is © 2026 The Regents of the University of California. The code is
      released under the
      <a href="https://github.com/${esc(CONFIG.repo)}/blob/main/LICENSE" target="_blank" rel="noopener">MIT License</a>,
      and the atlas data (every file the site loads from <code>data/</code>) under the
      <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">Creative Commons Attribution 4.0 International License (CC BY 4.0)</a>;
      see <a href="https://github.com/${esc(CONFIG.repo)}/blob/main/LICENSE-DATA" target="_blank" rel="noopener">LICENSE-DATA</a>.</p>
      <p>To reuse the data, attribute it as: <em>RhizoFunc Atlas, (c) 2026 The Regents of the
      University of California, licensed under CC BY 4.0.</em></p>
      <p>The RhizoFunc name and logo are not covered by either license: they are
      © 2026 The Regents of the University of California, all rights reserved.</p>
      <p>Cited publications are not covered by either license: they remain under their
      publishers' terms and are linked by DOI or PMID only. Compound identifiers and
      structure images are fetched from PubChem (NCBI) and are subject to NCBI's data
      usage policies.</p>
      <p>Function assignments are hypotheses, not established facts, and the data are
      provided as is, without warranty of any kind.</p>

      <h2>Funding</h2>
      <p>This tool was financially supported by the Energy &amp; Biosciences Institute (EBI) through the EBI-Shell program.</p>
    </div>`;
  document.title = "About — RhizoFunc";
}

// PubChem resolution (search misses) =============================
function classifyQuery(query) {
  const q = query.trim();
  if (/^\d+$/.test(q)) return "cid";
  if (/^[A-Z]{14}-[A-Z]{10}-[A-Z]$/i.test(q)) return "inchikey";
  // SMILES: no spaces, and uses structural characters a chemical name would not
  if (!/\s/.test(q) && /[=#@\[\]()\\/]/.test(q) && /[A-Za-z]/.test(q)) return "smiles";
  return "name";
}

async function pubchemResolve(query) {
  const kind = classifyQuery(query);
  const q = query.trim();

  const cidsFrom = async (url, options) => {
    const res = await fetch(url, options);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.IdentifierList?.CID?.[0] ?? null;
  };

  let cid = null;
  if (kind === "cid") {
    cid = q;
  } else if (kind === "inchikey") {
    cid = await cidsFrom(`${PUBCHEM}/inchikey/${encodeURIComponent(q)}/cids/JSON`);
  } else if (kind === "smiles") {
    // POST avoids URL-encoding breakage on /, #, + inside SMILES
    cid = await cidsFrom(`${PUBCHEM}/smiles/cids/JSON`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ smiles: q }),
    });
  } else {
    cid = await cidsFrom(`${PUBCHEM}/name/${encodeURIComponent(q)}/cids/JSON`);
    if (!cid && /[=#\[\]()]/.test(q)) {
      cid = await cidsFrom(`${PUBCHEM}/smiles/cids/JSON`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ smiles: q }),
      });
    }
  }
  if (!cid) return null;

  // NOTE: PubChem renamed the SMILES properties — `CanonicalSMILES` still returns
  // HTTP 200 but the value comes back under `ConnectivitySMILES`, so asking for the
  // legacy name silently yields undefined. Request `SMILES` and keep a fallback.
  const props = await fetch(
    `${PUBCHEM}/cid/${cid}/property/Title,MolecularFormula,InChIKey,SMILES/JSON`
  )
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const p = props?.PropertyTable?.Properties?.[0] || {};

  return {
    cid: String(cid),
    name: p.Title || q,
    formula: p.MolecularFormula || "",
    inchikey: p.InChIKey || "",
    smiles: p.SMILES || p.ConnectivitySMILES || "",
  };
}

async function renderMiss(container, query, forced = false) {
  container.innerHTML = "";

  const box = el("div", "empty");
  box.append(el("h2", null, forced ? "Look up a different compound" : "Not in the atlas yet"));
  const status = el("p");
  status.innerHTML = `<span class="spinner"></span> Checking PubChem for “${esc(query)}”…`;
  box.append(status);
  container.append(box);

  let hit = null;
  try {
    hit = await pubchemResolve(query);
  } catch (err) {
    console.error(err);
  }

  // Query changed while the lookup was in flight.
  const live = $("#q");
  if (live && live.value.trim() !== query.trim()) return;

  container.innerHTML = "";

  if (!hit) {
    const dead = el("div", "empty");
    dead.append(el("h2", null, "No such compound found"));
    dead.append(
      el("p", null,
        `Neither the atlas nor PubChem recognises “${query}”. Check the spelling, or ` +
        "try a PubChem CID, InChIKey, or SMILES string.")
    );
    const alts = didYouMean(query);
    if (alts.length) {
      dead.append(el("p", "result-meta", "Did you mean:"));
      const list = el("div");
      list.style.maxWidth = "560px";
      list.style.margin = "0 auto";
      for (const entry of alts) list.append(hitRow(entry, ""));
      dead.append(list);
    }
    container.append(dead);
    return;
  }

  // PubChem knows it — show what we can, then offer the request.
  const known = state.index.find((e) => e.c && e.c === hit.cid);
  if (known) {
    container.append(
      el("p", "result-meta", `PubChem resolved that to CID ${hit.cid}, which is in the atlas:`)
    );
    container.append(hitRow(known, `PubChem CID ${hit.cid}`));
    return;
  }

  const card = el("article", "card");
  const head = el("div", "card-head");

  const structure = el("div", "structure");
  const img = el("img");
  img.src = `${PUBCHEM}/cid/${hit.cid}/PNG`;
  img.alt = `Chemical structure of ${hit.name}`;
  img.onerror = () => {
    structure.innerHTML = "";
    structure.append(el("div", "placeholder", "structure unavailable"));
  };
  structure.append(img);
  head.append(structure);

  const ident = el("div", "card-ident");
  ident.append(el("h1", null, hit.name));
  const row = el("div", "ident-row");
  row.innerHTML =
    (hit.formula ? `<code>${esc(hit.formula)}</code> · ` : "") +
    `PubChem <a href="https://pubchem.ncbi.nlm.nih.gov/compound/${esc(hit.cid)}" ` +
    `target="_blank" rel="noopener">CID ${esc(hit.cid)}</a>`;
  ident.append(row);
  if (hit.inchikey) {
    const ik = el("div", "ident-row");
    ik.innerHTML = `<code>${esc(hit.inchikey)}</code>`;
    ident.append(ik);
  }
  ident.append(
    el("div", "synonyms",
      "Recognised by PubChem, but not yet assessed for rhizosphere function.")
  );
  head.append(ident);
  card.append(head);

  const body = el("div", "card-body");
  const pending = state.queue[norm(hit.name)] || state.queue[norm(query)];

  if (pending) {
    const note = el("div", "pending");
    const votes = Number(pending.thumbs_up || 0);
    note.innerHTML =
      `<strong>Already requested.</strong> This compound is queued as ` +
      `<a href="${esc(pending.url)}" target="_blank" rel="noopener">issue #${esc(pending.number)}</a>` +
      `, with ${votes} thumbs-up ${votes === 1 ? "reaction" : "reactions"}. ` +
      "Add one there to raise its priority — requests are run in batches, most-wanted first.";
    body.append(note);
  } else {
    const ask = el("p");
    ask.textContent =
      "Request a classification and it joins the public queue. Requests are run in " +
      "batches against the full pipeline, and the atlas is rebuilt afterwards.";
    body.append(ask);

    const btn = el("a", "btn", "Request classification →");
    btn.href = buildIssueUrl(hit);
    btn.target = "_blank";
    btn.rel = "noopener";
    body.append(btn);

    body.append(
      el("p", "hit-why",
        "Opens a prefilled GitHub issue. A free GitHub account is required to submit it.")
    );
  }
  card.append(body);
  container.append(card);
}

/** Prefilled GitHub issue-form URL; field names match the template's `id`s. */
function buildIssueUrl(hit) {
  const params = new URLSearchParams({
    template: CONFIG.issueTemplate,
    labels: CONFIG.issueLabel,
    title: `${hit.name} (CID ${hit.cid})`,
    compound_name: hit.name,
    cid: hit.cid,
    formula: hit.formula || "",
    inchikey: hit.inchikey || "",
    smiles: hit.smiles || "",
  });
  return `https://github.com/${CONFIG.repo}/issues/new?${params}`;
}

// Shared surface for batch.js ==========================================
// batch.js is a separate script rather than more of this file, and needs the
// same helpers and loaded data. Exposed explicitly so the coupling is one
// visible object instead of a scatter of implicit globals.
const RhizoFunc = {
  state,
  el,
  $,
  norm,
  esc,
  hitRow,
  badge,
  isLowConfidence,
  speciesChip,
  SPECIES,
  SPECIES_GROUPS,
  // batch.js and chemspace.js assign their own renderers here; these stubs keep
  // the routes honest if a script fails to load rather than throwing an opaque
  // TypeError.
  renderBatch(view) {
    view.innerHTML =
      '<div class="empty"><h2>Batch search unavailable</h2>' +
      "<p>The batch module did not load. Try a hard refresh.</p></div>";
  },
  renderAtlas(view) {
    view.innerHTML =
      '<div class="empty"><h2>Atlas unavailable</h2>' +
      "<p>The atlas module did not load. Try a hard refresh.</p></div>";
  },
};
window.RhizoFunc = RhizoFunc;

// Run ==========================================
boot();
