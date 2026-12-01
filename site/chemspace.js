// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Regents of the University of California
/* RhizoFunc — chemical-space atlas (beta).
 *
 * Every MS2 spectrum detected in a species' rhizosphere, placed by its DreaMS
 * embedding under one of six 2-D layouts, recoloured, filtered and inspected in
 * the browser. A restyled port of the pipeline's standalone page
 * (rhizofunc-pipeline/chemical_space/build_atlas_html.py), which also writes this
 * tab's data/chemspace.json and vendor/plotly.min.js when run with --site.
 *
 * Both are large (~1.5 MB of JSON, ~3.6 MB of plotly.js), so neither is loaded
 * until the tab is first opened, and both are then kept for the session.
 */

(function () {
  "use strict";

  const R = window.RhizoFunc;
  const { el, norm } = R;

  // Setup ==========================================
  const DATA_URL = "data/chemspace.json";
  const PLOTLY_URL = "vendor/plotly.min.js?v=2.30.0";

  // Short labels for the segmented control; M.layoutNames carries the long ones
  // (and a "(current)" tag that is pipeline bookkeeping, not reader-facing).
  const LAYOUT_LABELS = {
    umap: "UMAP", tsne: "t-SNE", tmap: "Tree", graph: "3-NN graph",
    communities: "Communities", pca: "PCA",
  };
  // Keys are the categorical fields of the payload, plus "triage" (continuous).
  // No "dataset" mode: v1.0-beta holds one dataset, so it would paint every point alike.
  const COLOR_MODES = [
    ["pathway", "Pathway", "NPClassifier pathway"],
    ["function", "Function", "Confident function (High or Medium), level 1"],
    ["triage", "Triage score", "Function triage score, from the MS2 spectrum alone"],
    ["hops", "Hops", "Graph hops to the nearest confident function"],
    ["polarity", "Polarity", "Ionization polarity"],
  ];
  const SEARCH_DELAY_MS = 140;  // same debounce as the main search box

  // Payload: D is per-spectrum, M is everything else (see build_atlas_html.py).
  let D = null;
  let M = null;
  let N = 0;
  let loading = null;
  let byName = null;  // lower-cased compound name -> search-index entry
  let byCompound = null;  // lower-cased compound name -> every spectrum carrying it
  const SIBLINGS_LISTED = 12;  // spectra of one compound listed in the panel before "+ N more"

  // View state survives leaving the tab, so a function card's "← Atlas" link
  // returns to the same layout, filter and selected point.
  const S = { layout: "umap", color: "pathway", species: -1, query: "", edges: false, selected: null };
  let gd = null;  // the live plot div, purged whenever the view is torn down

  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const fmt = (n) => n.toLocaleString();

  // Load ==========================================
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const tag = document.createElement("script");
      tag.src = src;
      tag.onload = resolve;
      tag.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.append(tag);
    });
  }

  function load() {
    if (!loading) {
      loading = Promise.all([
        window.Plotly ? null : loadScript(PLOTLY_URL),
        fetch(DATA_URL).then((r) => {
          if (!r.ok) throw new Error(`${DATA_URL}: HTTP ${r.status}`);
          return r.json();
        }),
      ]).then(([, payload]) => {
        D = payload.D;
        M = payload.M;
        N = D.comm.length;
        byName = new Map(R.state.index.map((e) => [norm(e.n), e]));
        // Same key as the atlas uses to join a spectrum to its card.
        byCompound = new Map();
        D.name.forEach((nm, i) => {
          if (!nm) return;
          const k = norm(nm);
          if (!byCompound.has(k)) byCompound.set(k, []);
          byCompound.get(k).push(i);
        });
      }).catch((err) => {
        loading = null;  // let a later visit retry
        throw err;
      });
    }
    return loading;
  }

  function purge() {
    if (gd && window.Plotly) window.Plotly.purge(gd);
    gd = null;
  }

  // View ==========================================
  async function renderAtlas(view) {
    purge();
    view.innerHTML = "";
    document.title = "Atlas (beta) — RhizoFunc";

    const back = el("a", "back", "← Search");
    back.href = "#/";
    view.append(back);

    const head = el("div", "prose cs-head");
    const h1 = el("h1", null, "Exudate atlas");
    h1.append(el("span", "badge beta", "beta"));
    head.append(h1);
    head.append(el("p", null,
      "Every MS2 spectrum detected in the rhizosphere of the eight cover crops of " +
      "2023_HYCV, placed by its DreaMS embedding so that spectra of similar molecules " +
      "sit together. Colour the map by what you want to see, narrow it to one species " +
      "or compound, and click a point for its annotation, its function triage score " +
      "and its nearest neighbours with a known function."));
    view.append(head);

    const status = el("p", "loading");
    status.innerHTML = '<span class="spinner"></span> Loading the map (about 5 MB, once per visit)…';
    view.append(status);

    try {
      await load();
    } catch (err) {
      console.error(err);
      if (!view.contains(status)) return;
      const box = el("div", "empty");
      box.append(el("h2", null, "The map could not be loaded"));
      box.append(el("p", null, "Check your connection and reload the page."));
      status.replaceWith(box);
      return;
    }
    // Navigated away (or re-entered the tab) while the data was arriving.
    if (!view.contains(status)) return;
    status.remove();

    const stats = el("p", "result-meta cs-stats");
    stats.textContent = [
      `${fmt(M.stats.spectra)} spectra`,
      `${fmt(M.stats.nodes)} molecule nodes`,
      `${fmt(M.stats.species)} species`,
      `${fmt(M.stats.confident)} spectra with a confident function`,
    ].join(" · ");
    head.append(stats);

    view.append(renderControls());

    const top = el("div", "cs-topline");
    top.append(el("div", "cs-legend"), el("div", "cs-scores"));
    view.append(top);

    const layout = el("div", "chart-layout");
    const main = el("div", "chart-main cs-main");
    gd = el("div", "cs-plot");
    main.append(gd);
    const side = el("aside", "drilldown-side cs-side");
    layout.append(main, side);
    view.append(layout);

    view.append(renderNotes());

    draw();
    gd.on("plotly_click", (ev) => {
      const p = ev.points.find((q) => q.curveNumber === 2);
      if (!p) return;
      S.selected = p.customdata;
      draw();
    });
  }

  // Controls ----------------------------------------------------------
  function segmented(label, options, key, onPick) {
    const g = el("div", "control-group");
    g.append(el("span", "control-label", label));
    const seg = el("div", "segmented");
    for (const [value, text, title] of options) {
      const btn = el("button", "seg-btn", text);
      btn.type = "button";
      btn.dataset.value = String(value);
      if (title) btn.title = title;
      btn.classList.toggle("is-on", S[key] === value);
      btn.addEventListener("click", () => {
        S[key] = value;
        seg.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("is-on", b === btn));
        if (onPick) onPick(value);
        draw();
      });
      seg.append(btn);
    }
    g.append(seg);
    return g;
  }

  function renderControls() {
    const bar = el("div", "chart-controls cs-controls");

    bar.append(segmented("Layout",
      M.layoutOrder.map((k) => [k, LAYOUT_LABELS[k] || M.layoutNames[k], M.layoutNames[k]]),
      "layout"));
    const edges = segmented("Edges", [[false, "Off"], [true, "On"]], "edges");
    edges.id = "cs-edges";
    bar.append(edges);
    bar.append(segmented("Colour by", COLOR_MODES.map(([k, short, long]) => [k, short, long]), "color"));

    // Species, grouped the same way as the Species tab.
    const spField = el("label", "control-group");
    spField.append(el("span", "control-label", "Species"));
    const sel = el("select", "cs-select");
    sel.append(new Option("All species", "-1"));
    const listed = new Set();
    for (const group of R.SPECIES_GROUPS) {
      const og = document.createElement("optgroup");
      og.label = group;
      for (const sp of R.SPECIES.filter((s) => s.group === group)) {
        const k = M.species.indexOf(sp.name);
        if (k < 0) continue;
        og.append(new Option(sp.name, String(k)));
        listed.add(k);
      }
      if (og.children.length) sel.append(og);
    }
    // A species the map knows but the site's SPECIES list does not, kept
    // reachable rather than silently dropped.
    const extra = M.species.map((name, k) => [name, k]).filter(([, k]) => !listed.has(k));
    if (extra.length) {
      const og = document.createElement("optgroup");
      og.label = "Other";
      extra.forEach(([name, k]) => og.append(new Option(name, String(k))));
      sel.append(og);
    }
    sel.value = String(S.species);
    sel.addEventListener("change", () => { S.species = Number(sel.value); draw(); });
    spField.append(sel);
    bar.append(spField);

    const qField = el("label", "control-group cs-find");
    qField.append(el("span", "control-label", "Find compound"));
    const input = el("input", "cs-input");
    input.type = "search";
    input.placeholder = "e.g. coumarin";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = S.query;
    let timer = null;
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => { S.query = input.value.trim(); draw(); }, SEARCH_DELAY_MS);
    });
    qField.append(input);
    bar.append(qField);

    return bar;
  }

  // Plot ==========================================
  function rampColor(t) {
    const r = M.ramp;
    const p = Math.max(0, Math.min(1, t)) * (r.length - 1);
    const i = Math.min(Math.floor(p), r.length - 2);
    const a = r[i], b = r[i + 1], f = p - i;
    const hex = (h, k) => parseInt(h.slice(1 + 2 * k, 3 + 2 * k), 16);
    return "rgb(" + [0, 1, 2].map((k) => Math.round(hex(a, k) + (hex(b, k) - hex(a, k)) * f)).join(",") + ")";
  }

  /** Indices of the spectra drawn in colour, in draw order (last on top). */
  function highlighted() {
    const q = S.query.toLowerCase();
    const idx = [];
    for (let i = 0; i < N; i++) {
      if (S.species >= 0 && !D.species[i].includes(S.species)) continue;
      if (q && !D.name[i].toLowerCase().includes(q)) continue;
      if (S.color === "function" && D.function[i] < 0) continue;
      if (S.color === "triage" && D.triagePct[i] === null) continue;
      idx.push(i);
    }
    // Rare / important on top
    if (S.color === "triage") idx.sort((a, b) => D.triagePct[a] - D.triagePct[b]);
    if (S.color === "hops") idx.sort((a, b) => D.hops[b] - D.hops[a]);
    return idx;
  }

  function colorOf(i) {
    if (S.color === "triage") return rampColor(D.triagePct[i] / 100);
    const c = M.categorical[S.color], k = D[S.color][i];
    return k < 0 ? M.contextGrey : c.colors[k];
  }

  /** Segments from the selected spectrum to its molecule node's 3-NN neighbours. */
  function nodeLines(x, y) {
    const xs = [], ys = [];
    if (S.selected === null) return { x: xs, y: ys };
    for (const [m] of M.nodeNbrs[D.node[S.selected]]) {
      const r = M.nodeRep[m];
      xs.push(x[S.selected], x[r], null);
      ys.push(y[S.selected], y[r], null);
    }
    return { x: xs, y: ys };
  }

  /** Every spectrum of the selected spectrum's compound (just itself when unnamed). */
  function siblings(i) {
    return D.name[i] ? byCompound.get(norm(D.name[i])) : [i];
  }

  function layoutEdges(x, y) {
    const E = M.layoutEdges[S.layout];
    const xs = [], ys = [];
    if (!E || !S.edges) return { x: xs, y: ys };
    for (const [a, b] of E) {
      const ra = M.nodeRep[a], rb = M.nodeRep[b];
      xs.push(x[ra], x[rb], null);
      ys.push(y[ra], y[rb], null);
    }
    return { x: xs, y: ys };
  }

  function draw() {
    if (!gd) return;
    const [x, y] = D.layouts[S.layout];
    const idx = highlighted();
    const ink = css("--ink"), ink3 = css("--ink-3"), sans = css("--sans"), mono = css("--mono");
    // WebGL when available (fast for ~14k points); SVG otherwise, so the map still draws.
    const type = hasWebGL() ? "scattergl" : "scatter";
    const ed = layoutEdges(x, y);
    const nb = nodeLines(x, y);
    const sel = S.selected;
    const sib = sel === null ? [] : siblings(sel).filter((j) => j !== sel);

    const traces = [
      { type, mode: "lines", x: ed.x, y: ed.y, hoverinfo: "skip",
        line: { color: css("--line"), width: 0.5 } },
      { type, mode: "markers", x, y, hoverinfo: "skip",
        marker: { size: 3, color: M.contextGrey } },
      { type, mode: "markers", x: idx.map((i) => x[i]), y: idx.map((i) => y[i]),
        customdata: idx,
        marker: { size: idx.length < 2000 ? 5 : 3.5, color: idx.map(colorOf) },
        text: idx.map((i) => `<b>${D.name[i] || "Unannotated"}</b><br>${D.id[i]}`),
        hovertemplate: "%{text}<extra></extra>" },
      // Overlays use the same trace type as the points: plotly paints WebGL above SVG.
      { type, mode: "lines", x: nb.x, y: nb.y, hoverinfo: "skip", line: { color: ink, width: 1 } },
      { type, mode: "markers", x: sel === null ? [] : [x[sel]], y: sel === null ? [] : [y[sel]],
        hoverinfo: "skip",
        marker: { size: 13, color: "rgba(0,0,0,0)", line: { color: ink, width: 2 } } },
      // The other spectra of the same compound, ringed wherever they sit (filtered out or not).
      { type, mode: "markers", x: sib.map((j) => x[j]), y: sib.map((j) => y[j]),
        hoverinfo: "skip",
        marker: { size: 10, color: "rgba(0,0,0,0)", line: { color: ink, width: 1.6 } } },
    ];
    const isBubbles = S.layout === "communities";
    const layout = {
      margin: { l: 8, r: 8, t: 8, b: 8 }, showlegend: false, dragmode: "pan",
      xaxis: { visible: false }, yaxis: { visible: false, scaleanchor: "x" },
      paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
      font: { family: sans, color: ink },
      hoverlabel: { bgcolor: ink, bordercolor: ink, font: { family: sans, size: 12, color: css("--paper") } },
      uirevision: S.layout,  // keep the zoom across recolouring; reset it on a layout switch
      shapes: !isBubbles ? [] : M.communities.map((c) => ({
        type: "circle", xref: "x", yref: "y", layer: "below",
        x0: c.x - c.r, x1: c.x + c.r, y0: c.y - c.r, y1: c.y + c.r,
        line: { color: ink3, width: 0.8 } })),
      annotations: !isBubbles ? [] : M.communities.filter((c) => c.n >= 15).map((c) => ({
        x: c.x, y: c.y + c.r, text: String(c.rank), showarrow: false, yshift: 7,
        font: { family: mono, size: 10, color: ink3 }, hovertext: `${c.label} (${c.n} nodes)` })),
    };
    window.Plotly.react(gd, traces, layout, {
      responsive: true, scrollZoom: true, displaylogo: false,
      modeBarButtonsToRemove: ["select2d", "lasso2d", "autoScale2d"],
      toImageButtonOptions: { format: "svg", filename: `rhizofunc_atlas_${S.layout}_${S.color}` },
    });

    // The edges toggle only means something for the two layouts that have edges.
    const hasEdges = Boolean(M.layoutEdges[S.layout]);
    document.querySelectorAll("#cs-edges .seg-btn").forEach((b) => {
      b.disabled = !hasEdges;
      b.title = hasEdges ? "" : "Only the Tree and 3-NN graph layouts have edges";
    });
    drawLegend();
    drawScores(idx.length);
    renderPanel();
  }

  let webgl = null;
  function hasWebGL() {
    if (webgl === null) {
      try {
        const c = document.createElement("canvas");
        webgl = Boolean(c.getContext("webgl") || c.getContext("experimental-webgl"));
      } catch (e) {
        webgl = false;
      }
    }
    return webgl;
  }

  function drawLegend() {
    const box = document.querySelector(".cs-legend");
    if (!box) return;
    box.innerHTML = "";
    box.append(el("div", "legend-title", COLOR_MODES.find(([k]) => k === S.color)[2]));
    const items = el("div", "legend-items");
    if (S.color === "triage") {
      const ramp = el("span", "legend-ramp");
      ramp.style.background = `linear-gradient(90deg, ${M.ramp.join(", ")})`;
      items.append(el("span", "legend-item", "Low"), ramp,
        el("span", "legend-item", "High percentile · positive mode only"));
    } else {
      const c = M.categorical[S.color];
      c.levels.forEach((lv, k) => {
        const item = el("span", "legend-item");
        const dot = el("span", "legend-dot");
        dot.style.background = c.colors[k];
        const text = S.color === "hops" && lv === "0" ? "0 (has one)" : lv;
        item.append(dot, document.createTextNode(text));
        items.append(item);
      });
    }
    box.append(items);
  }

  function drawScores(nShown) {
    const box = document.querySelector(".cs-scores");
    if (!box) return;
    const s = M.layoutScores[S.layout];
    box.innerHTML = "";
    const scores = el("div");
    scores.title =
      "How faithful this layout is to the DreaMS space (see “How to read this map” below)";
    scores.textContent = `local ${s[0].toFixed(2)} · global ${s[1].toFixed(2)} · ` +
      `pathway ${s[2].toFixed(2)}` + (S.layout === "communities" ? " (at bubble centres)" : "");
    box.append(scores, el("div", null, `${fmt(nShown)} of ${fmt(N)} spectra in colour`));
  }

  // Side panel ==========================================
  function renderPanel() {
    const side = document.querySelector(".cs-side");
    if (!side) return;
    side.innerHTML = "";

    if (S.selected === null) {
      const box = el("div", "drill-placeholder");
      box.append(el("div", "drill-placeholder-title", "No point selected"));
      box.append(el("p", null,
        "Click a point to see that spectrum's annotation, the species it was " +
        "detected in, and its nearest neighbours with a known function. Scroll to " +
        "zoom, drag to pan, double-click to reset."));
      side.append(box);
      return;
    }

    const i = S.selected;
    const entry = D.name[i] ? byName.get(norm(D.name[i])) : null;

    const head = el("div", "drill-head");
    const title = el("div");
    const name = el(entry ? "a" : "div", "drill-l2", D.name[i] || "Unannotated spectrum");
    if (entry) name.href = `#/c/${entry.s}`;
    title.append(name, el("div", "drill-sub cs-id", D.id[i]));
    const close = el("button", "linkish", "Close");
    close.addEventListener("click", () => { S.selected = null; draw(); });
    head.append(title, close);
    side.append(head);

    // The function card is the site's answer for an annotated compound, so it
    // leads; the map's own facts follow.
    if (entry) {
      side.append(el("div", "cs-label", "Function card"));
      side.append(R.hitRow(entry, ""));
    }

    const facts = el("dl", "cs-facts");
    const fact = (label, value) => {
      const dd = el("dd");
      if (value instanceof Node) dd.append(value);
      else dd.textContent = value;
      facts.append(el("dt", null, label), dd);
    };
    fact("Precursor m/z", D.mz[i] ?? "—");
    fact("RT (min)", D.rt[i] ?? "—");
    fact("Annotation level", D.level[i] || "—");
    fact("Pathway", D.pathway[i] < 0 ? "Unknown" : M.categorical.pathway.levels[D.pathway[i]]);
    fact("Class", D.cls[i] || "—");
    if (!entry) fact("Atlas function", D.anyFunc[i] || "—");
    const chips = el("div", "species-row");
    D.species[i].forEach((k) => chips.append(R.speciesChip(M.species[k])));
    fact("Detected in", D.species[i].length ? chips : "—");
    fact("Triage score", D.triagePct[i] === null
      ? "Not scored (negative mode)"
      : `percentile ${D.triagePct[i]} · est. precision ${Math.round(D.triagePrec[i] * 100)}%`);
    const n = D.node[i];
    fact("Molecule node",
      `${M.nodeSize[n]} spectr${M.nodeSize[n] === 1 ? "um" : "a"}`);
    const hop = M.categorical.hops.levels[D.hops[i]];
    fact("Hops to function", hop === undefined ? "—" : hop === "0" ? "0 (its node has a confident function)" : hop);
    const cm = M.communities[D.comm[i] - 1];
    if (cm) {
      fact("Community", `#${cm.rank} ${cm.label} · ${fmt(cm.n)} nodes, ` +
        `${Math.round(cm.share * 100)}% with a confident function`);
    }
    side.append(facts);
    if (D.name[i]) side.append(compoundSpectra(i));

    const neighbours = D.nb[i].filter(([nm]) => nm);
    if (neighbours.length) {
      side.append(el("div", "cs-label", "Nearest neighbours with a function"));
      if (D.nbAgree[i] !== null) {
        side.append(el("p", "drill-sub cs-agree",
          `A neighbour this close shares the level-1 function ` +
          `${Math.round(D.nbAgree[i] * 100)}% of the time.`));
      }
      for (const [nm, fn, sim] of neighbours) {
        const nbEntry = byName.get(norm(nm));
        const row = nbEntry ? R.hitRow(nbEntry, "") : el("div", "hit", `${nm} — ${fn}`);
        if (sim !== null) row.append(el("div", "hit-why", `spectral similarity ${sim.toFixed(2)}`));
        side.append(row);
      }
    }
  }

  /** "N spectra of this compound": where else it was measured, and whether those spectra agree. */
  function compoundSpectra(i) {
    const box = el("div", "cs-compound");
    const all = siblings(i);
    box.append(el("div", "cs-label", all.length === 1
      ? "The only spectrum of this compound"
      : `${fmt(all.length)} spectra of this compound · ringed on the map`));
    if (all.length === 1) return box;

    const pol = (j) => M.categorical.polarity.levels[D.polarity[j]];
    const samePol = all.filter((j) => pol(j) === pol(i));
    const sameNode = all.filter((j) => D.node[j] === D.node[i]);
    const notes = [`${fmt(sameNode.length)} of ${fmt(all.length)} in this point's molecule node ` +
      "(DreaMS similarity ≥ 0.9)"];
    if (samePol.length < all.length) {
      notes.push(`${fmt(all.length - samePol.length)} in the other polarity: a positive and a negative ` +
        "spectrum of one compound look different to DreaMS, so they sit apart");
    }
    box.append(el("p", "drill-sub cs-agree", notes.join(". ") + "."));

    // This point first, then the others by mode.
    const label = (j) => M.modes[D.mode[j]];
    const others = all.filter((j) => j !== i).sort((a, b) => label(a).localeCompare(label(b)));
    const list = el("ul", "cs-siblings");
    [i, ...others].slice(0, SIBLINGS_LISTED).forEach((j) => {
      const li = el("li");
      const text = `${label(j)} · m/z ${D.mz[j] ?? "—"} · RT ${D.rt[j] ?? "—"}`;
      if (j === i) {
        li.append(el("span", "cs-sibling-this", text), el("span", "drill-sub", " (this point)"));
      } else {
        const b = el("button", "linkish", text);
        b.addEventListener("click", () => { S.selected = j; draw(); });
        li.append(b);
      }
      list.append(li);
    });
    box.append(list);
    if (all.length > SIBLINGS_LISTED) {
      box.append(el("p", "drill-sub", `+ ${fmt(all.length - SIBLINGS_LISTED)} more, all ringed on the map`));
    }
    return box;
  }

  // Notes ==========================================
  function renderNotes() {
    const notes = el("section", "prose cs-notes");
    notes.innerHTML = `
      <h2>How to read this map</h2>
      <p><strong>Layouts.</strong> DreaMS describes each spectrum with 1,024 numbers;
      a layout is one way of flattening that onto a page so that similar spectra land
      close together. None can keep everything, so each trades something away:</p>
      <ul class="cs-layouts">
        <li><strong>UMAP</strong> links each spectrum to its 15 most similar ones and
        arranges the points so those links stay short. A good all-round overview: tight
        local groups, with some sense of how the groups relate.</li>
        <li><strong>t-SNE</strong> works the same way but cares only about each point's
        close neighbours. It keeps similar molecules together best, but the gaps and
        positions between clusters mean nothing.</li>
        <li><strong>Tree</strong> joins every molecule to its most similar ones by a
        single branching tree (the TMAP layout used in the DreaMS paper), drawn outward
        from the centre. Every branch is a real similarity link, so read along the
        branches, not across them.</li>
        <li><strong>3-NN graph</strong> connects each molecule to its 3 most similar
        ones and lets the network settle like a web of springs, so tightly linked
        groups pull together.</li>
        <li><strong>Communities</strong> splits that same network into groups of closely
        linked molecules (Leiden clustering) and draws each group as a bubble, numbered
        from the largest, with similar groups placed near each other. The coarsest view,
        and the easiest to label.</li>
        <li><strong>PCA</strong> is a plain projection onto the two directions along which
        the spectra differ most. The only layout whose axes and large distances mean
        something, but most points crowd into the middle.</li>
      </ul>
      <p>The scores above the map say how faithful the current layout is. <em>Local</em>:
      the share of each molecule's 15 nearest DreaMS neighbours still among its 15 nearest
      on screen. <em>Global</em>: how well distances on screen follow distances in DreaMS
      (rank correlation). <em>Pathway</em>: the share of on-screen neighbours in the same
      NPClassifier pathway (0.41 in the DreaMS space itself). In no layout are the
      distances between far-apart regions meaningful.</p>
      <p><strong>Modes.</strong> The two acquisition modes, reversed-phase positive
      (RP_pos) and HILIC negative (HILIC_neg), differ in chromatography and polarity,
      not only in chemistry, and the map shows it: three in four of a HILIC_neg
      spectrum's nearest neighbours are HILIC_neg too, against one in six by chance.
      Compare species within a mode first. DreaMS was pretrained on positive-mode spectra only, so
      negative-mode positions deserve less weight.</p>
      <p><strong>Triage score.</strong> The chance that a compound has a confident (High
      or Medium) function in the atlas, predicted from its spectrum and precursor m/z
      alone, calibrated on scaffolds the model never saw (AUROC 0.71; the top 10% hold
      about 2.4× the base rate). It flags candidates for follow-up; it does not say which
      function. Positive mode only.</p>
      <p><strong>Neighbours.</strong> The nearest spectra of other compounds that carry a
      function. The agreement rate is how often a neighbour that similar shares the
      level-1 function, measured on the atlas.</p>
      <p><strong>Hops.</strong> Steps in the 3-nearest-neighbour graph of molecule nodes
      from this spectrum's node to the nearest node with a confident function; the
      dark blue regions are functional dark matter.</p>`;
    return notes;
  }

  // Wiring ==========================================
  const onAtlas = () => location.hash.replace(/^#\/?/, "").split("/")[0] === "atlas";

  // Leaving the tab: free the WebGL context and plotly's resize listener.
  window.addEventListener("hashchange", () => { if (!onAtlas()) purge(); });

  // Escape clears the selected point, as it clears a selected bubble in batch.js.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && onAtlas() && gd && S.selected !== null) {
      S.selected = null;
      draw();
    }
  });

  R.renderAtlas = renderAtlas;
})();
