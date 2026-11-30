// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Regents of the University of California
/* RhizoFunc — batch search.
 *
 * Upload a CSV of compound identifiers, each labelled with a group (species,
 * functional group, treatment), and get the functional composition of those
 * groups as an interactive bubble plot.
 *
 * The chart reproduces 1-Rhizo_function_bubble.R from the analysis pipeline:
 * groups on x, Level-2 function on y, size = count, colour and facet row =
 * Level-1 function, ordered the same way. Everything runs in the browser
 * against the already-loaded search index — no upload, no server, no build step.
 */

(function () {
  "use strict";

  const R = window.RhizoFunc;
  const { el, esc, norm } = R;

  // Level-1 palette, matching func_l1_pal in the pipeline's plot style config
  // (z-Plot_style_and_palette/2023_HYCV/plot_style_2023_HYCV.R) so the website
  // and the paper figures tell the same visual story.
  //
  // This palette does not pass a standalone colourblind-safety check: Abiotic
  // stress response and Carbon transformation are close under protanopia. It is
  // kept because colour here is fully REDUNDANT with facet position — every
  // bubble sits in a labelled row for its L1 — so identity is never
  // colour-alone. The table view below is the required relief for the
  // low-contrast swatches.
  const L1_COLORS = {
    "Nutrient acquisition & cycling": "#4e79a7",
    "Microbial interactions": "#f28e2b",
    "Biotic stress response": "#e15759",
    "Abiotic stress response": "#f1ce63",
    "Carbon transformation": "#8cd17d",
    "Soil structure modification": "#9d7660",
    "Toxic element biogeochemistry": "#499894",
  };
  const L1_FALLBACK = "#8f8f8f";

  const CONFIDENCE_SETS = {
    "high-medium": ["High", "Medium"],
    all: ["High", "Medium", "Low"],
    high: ["High"],
  };

  // Axis label used when the upload carries no group column.
  const UNGROUPED = "All compounds";

  /**
   * Composite map key. A single helper so the write and read sites can never
   * drift apart — they silently did once, one using a NUL byte and the other a
   * space, which made every lookup miss without raising anything.
   *
   * JSON.stringify rather than a separator character: it is collision-proof for
   * arbitrary group and category names (quotes and backslashes get escaped) and
   * stays plain ASCII. A raw NUL separator also worked, but made grep classify
   * this file as binary and skip it silently.
   */
  const cellKey = (a, b) => JSON.stringify([a, b]);

  // Module state for the current upload.
  let S = null;

  function freshState() {
    return {
      rows: [],          // parsed CSV rows (arrays)
      headers: [],       // header names
      idCol: -1,
      groupCol: -1,
      confidence: "high-medium",
      metric: "count",   // "count" | "pct"
      secondary: false,  // also count each compound under its secondary function
      view: "chart",     // "chart" | "table"
      selected: null,    // {group, l2}
      fileName: "",
      matched: null,     // computed by classify()
    };
  }

  // CSV parsing ==========================================
  /**
   * RFC4180-ish parser: quoted fields may contain the delimiter, newlines, and
   * doubled quotes ("") as a literal quote. Handles CRLF and a leading BOM.
   * Hand-rolled so the site keeps zero third-party code.
   */
  function parseDelimited(text, delimiter) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];

      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }  // escaped quote
          else inQuotes = false;
        } else {
          field += ch;
        }
        continue;
      }

      if (ch === '"') { inQuotes = true; continue; }
      if (ch === delimiter) { row.push(field); field = ""; continue; }
      if (ch === "\r") continue;                            // CRLF -> LF
      if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; continue; }
      field += ch;
    }
    // Trailing field/row, unless the file ended on a newline.
    if (field !== "" || row.length) { row.push(field); rows.push(row); }

    return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
  }

  /** Pick the delimiter by counting candidates in the header line. */
  function sniffDelimiter(text) {
    const firstLine = text.split(/\r?\n/, 1)[0] || "";
    const counts = [",", "\t", ";"].map((d) => [d, firstLine.split(d).length - 1]);
    counts.sort((a, b) => b[1] - a[1]);
    return counts[0][1] > 0 ? counts[0][0] : ",";
  }

  function parseCSV(text) {
    const rows = parseDelimited(text, sniffDelimiter(text));
    if (!rows.length) return { headers: [], rows: [] };
    const headers = rows[0].map((h, i) => String(h).trim() || `column ${i + 1}`);
    return { headers, rows: rows.slice(1) };
  }

  // Matching ==========================================
  /**
   * Lookup tables over the atlas index, built once per upload.
   *
   * Matching is STRICT — exact name, exact synonym, or PubChem CID. No fuzzy
   * matching: across hundreds of rows a near-miss would silently attribute the
   * wrong function to the wrong compound. Formula is excluded for the same
   * reason (many compounds share one).
   */
  function buildLookup() {
    const byName = new Map();
    const byCid = new Map();
    for (const entry of R.state.index) {
      const key = norm(entry.n);
      if (!byName.has(key)) byName.set(key, entry);
      for (const syn of entry.y || []) {
        const s = norm(syn);
        if (!byName.has(s)) byName.set(s, entry);
      }
      if (entry.c && !byCid.has(entry.c)) byCid.set(entry.c, entry);
    }
    return { byName, byCid };
  }

  function lookupOne(raw, lookup) {
    const value = String(raw == null ? "" : raw).trim();
    if (!value) return null;
    if (/^\d+$/.test(value)) return lookup.byCid.get(value) || null;
    return lookup.byName.get(norm(value)) || null;
  }

  /** How well does a column match the atlas? Used to auto-pick the id column. */
  function matchRate(rows, colIndex, lookup) {
    let hits = 0;
    let seen = 0;
    const limit = Math.min(rows.length, 400);   // sampling is enough to rank
    for (let i = 0; i < limit; i++) {
      const value = rows[i][colIndex];
      if (value == null || String(value).trim() === "") continue;
      seen++;
      if (lookupOne(value, lookup)) hits++;
    }
    return seen ? hits / seen : 0;
  }

  function distinctCount(rows, colIndex) {
    const set = new Set();
    for (const row of rows) {
      const v = String(row[colIndex] == null ? "" : row[colIndex]).trim();
      if (v) set.add(v);
    }
    return set.size;
  }

  /** Auto-detect: id column = best match rate; group column = fewest distinct values. */
  function autoDetectColumns(headers, rows, lookup) {
    let idCol = 0;
    let best = -1;
    headers.forEach((_, i) => {
      const rate = matchRate(rows, i, lookup);
      if (rate > best) { best = rate; idCol = i; }
    });

    let groupCol = -1;
    let fewest = Infinity;
    headers.forEach((_, i) => {
      if (i === idCol) return;
      const n = distinctCount(rows, i);
      // A column where every value is unique is an identifier, not a grouping.
      if (n > 1 && n < fewest && n <= Math.max(30, rows.length * 0.5)) {
        fewest = n;
        groupCol = i;
      }
    });
    // Leave it at -1 when nothing looks like a grouping (e.g. a single-column
    // file, or one where every other column is free text). The chart then plots
    // the upload as one group rather than inventing a meaningless axis.
    return { idCol, groupCol };
  }

  /**
   * Resolve every row into one of four buckets, all of which are surfaced to
   * the user so nothing silently disappears from their upload.
   *
   * Rows are deduplicated on (resolved compound, group). Untargeted metabolomics
   * tables are usually per-FEATURE, so one metabolite can appear several times
   * in the same group — in this dataset up to 3x. The chart counts metabolites,
   * so counting a compound once per feature would inflate every bubble. This
   * matches 1-Rhizo_function_bubble.R, which reads the already-deduplicated
   * membership table. Deduping on the resolved slug (not the raw string) also
   * collapses a compound supplied once by name and once by CID.
   *
   * A compound legitimately appearing under SEVERAL groups is still counted
   * under each — also matching the R script.
   */
  function classify() {
    const lookup = buildLookup();
    const allowed = CONFIDENCE_SETS[S.confidence];

    const plotted = [];        // matched, has function, passes confidence
    const negatives = [];      // matched, atlas found no function
    const belowConf = [];      // matched with a function, filtered out
    const unmatched = [];      // not in the atlas

    const seenPairs = new Set();
    const seenUnmatched = new Set();
    let duplicateRows = 0;

    for (const row of S.rows) {
      const rawId = String(row[S.idCol] == null ? "" : row[S.idCol]).trim();
      // A group column is optional: with none selected the whole upload is a
      // single group, which still plots (one x position) and still drills down.
      const group = S.groupCol < 0
        ? UNGROUPED
        : (String(row[S.groupCol] == null ? "" : row[S.groupCol]).trim() || "(no group)");
      if (!rawId) continue;

      const entry = lookupOne(rawId, lookup);

      if (!entry) {
        const key = cellKey(norm(rawId), group);
        if (seenUnmatched.has(key)) { duplicateRows++; continue; }
        seenUnmatched.add(key);
        unmatched.push({ id: rawId, group });
        continue;
      }

      const key = cellKey(entry.s, group);
      if (seenPairs.has(key)) { duplicateRows++; continue; }
      seenPairs.add(key);

      if (entry.t !== "has_function") { negatives.push({ id: rawId, group, entry }); continue; }
      if (!allowed.includes(entry.q)) { belowConf.push({ id: rawId, group, entry }); continue; }

      plotted.push({ id: rawId, group, entry });
    }

    return { plotted, negatives, belowConf, unmatched, duplicateRows };
  }

  // Aggregation ==========================================
  /**
   * group x L1 x L2 -> count, ordered exactly as 1-Rhizo_function_bubble.R:
   *   x (groups)     total count descending
   *   y (L2)         count descending, drawn top-down
   *   facets (L1)    functional_taxonomy.tsv L1_order
   */
  function aggregate(plotted) {
    const cells = new Map();          // cellKey(group, l2) -> {group,l1,l2,count,compounds}
    const groupTotals = new Map();
    const l2Totals = new Map();
    const l2ToL1 = new Map();

    // Compounds counted once per group, for honest labelling: with secondary
    // assignments on, a compound occupies two cells, so the assignment total is
    // no longer the number of compounds and must not be labelled as such.
    const groupCompounds = new Map();

    for (const rec of plotted) {
      const { group } = rec;
      groupCompounds.set(group, (groupCompounds.get(group) || 0) + 1);

      // A compound contributes its primary assignment always, and its secondary
      // only when the toggle is on. Guarded against a secondary that repeats the
      // primary category, which would double-count one compound in one cell.
      const pairs = [[rec.entry.l1, rec.entry.l2, false]];
      if (S.secondary && rec.entry.l1b && rec.entry.l2b && rec.entry.l2b !== rec.entry.l2) {
        pairs.push([rec.entry.l1b, rec.entry.l2b, true]);
      }

      for (const [l1, l2, isSecondary] of pairs) {
        if (!l1 || !l2) continue;

        const key = cellKey(group, l2);
        let cell = cells.get(key);
        if (!cell) { cell = { group, l1, l2, count: 0, compounds: [] }; cells.set(key, cell); }
        cell.count++;
        cell.compounds.push({ entry: rec.entry, secondary: isSecondary });

        groupTotals.set(group, (groupTotals.get(group) || 0) + 1);
        l2Totals.set(l2, (l2Totals.get(l2) || 0) + 1);
        l2ToL1.set(l2, l1);
      }
    }

    // Percentage within each group (columns sum to 100), as in the R script.
    for (const cell of cells.values()) {
      const total = groupTotals.get(cell.group) || 1;
      cell.pct = (100 * cell.count) / total;
    }

    const groups = [...groupTotals.keys()].sort(
      (a, b) => groupTotals.get(b) - groupTotals.get(a) || a.localeCompare(b)
    );

    // Facet order from the taxonomy, restricted to L1s actually present.
    const taxonomyOrder = (R.state.taxonomy?.level_1 || []).map((x) => x.name);
    const presentL1 = new Set([...l2ToL1.values()]);
    const l1Order = taxonomyOrder.filter((name) => presentL1.has(name));
    for (const name of presentL1) if (!l1Order.includes(name)) l1Order.push(name);

    // Within each facet, L2 rows by total count descending (highest at top).
    const facets = l1Order.map((l1) => ({
      l1,
      rows: [...l2Totals.keys()]
        .filter((l2) => l2ToL1.get(l2) === l1)
        .sort((a, b) => l2Totals.get(b) - l2Totals.get(a) || a.localeCompare(b)),
    }));

    return { cells, groups, facets, groupTotals, l2Totals, groupCompounds };
  }

  // Chart ==========================================
  const CHART = {
    marginLeft: 300,     // Level-2 names are long; wider now that type is larger
    marginRight: 12,
    marginTop: 4,
    marginBottom: 104,   // angled group labels
    rowHeight: 34,       // roomier rows
    stripHeight: 28,
    facetGap: 18,
    rMin: 5,             // keeps a single-compound bubble clickable
    rMax: 19,
    labelSize: 13,       // y and x tick labels
    stripSize: 13,       // Level-1 strip headers
  };

  /**
   * Truncate a y-axis label to the left margin, keeping the full text in a
   * <title> so hovering still reveals it. Estimated rather than measured:
   * getComputedTextLength needs the node in the document, and this runs while
   * the SVG is still detached.
   */
  function fitLabel(text, maxPx, fontSize) {
    const perChar = fontSize * 0.56;      // ~average advance for this sans
    const maxChars = Math.floor(maxPx / perChar);
    return text.length <= maxChars ? text : text.slice(0, Math.max(1, maxChars - 1)) + "\u2026";
  }

  const colorFor = (l1) => L1_COLORS[l1] || L1_FALLBACK;

  // Width available to the chart. The side panel is only laid out beside the
  // chart on wide viewports; below that the two stack and the chart gets the
  // full width. Must agree with the .chart-layout breakpoint in style.css.
  const SIDE_PANEL_W = 300;
  const SIDE_BY_SIDE_MIN = 920;

  function chartWidth() {
    const gutters = 48;
    const container = Math.min(1240, window.innerWidth - gutters);
    const sideBySide = window.innerWidth >= SIDE_BY_SIDE_MIN;
    const avail = container - (sideBySide ? SIDE_PANEL_W + 24 : 0);
    return Math.max(560, avail);
  }

  /** Nice round legend breaks up to max. */
  function sizeBreaks(max) {
    if (max <= 1) return [1];
    if (max <= 4) return [1, max];
    const mid = Math.round(max / 2);
    return [...new Set([1, mid, max])];
  }

  /**
   * Build the bubble chart as one inline SVG.
   *
   * Layout mirrors the R script: facet rows per Level-1 (taxonomy order) with
   * height proportional to that facet's Level-2 count (ggh4x::force_panelsizes),
   * a shared x axis at the bottom with 35-degree labels, and bubble AREA — not
   * radius — proportional to count.
   */
  function drawChart(agg, width) {
    const NS = "http://www.w3.org/2000/svg";
    const { marginLeft, marginRight, marginTop, marginBottom,
            rowHeight, stripHeight, facetGap, rMin, rMax } = CHART;

    const plotWidth = Math.max(160, width - marginLeft - marginRight);
    const facets = agg.facets.filter((f) => f.rows.length);
    const plotHeight = facets.reduce(
      (h, f) => h + stripHeight + f.rows.length * rowHeight + facetGap, 0
    );
    const height = marginTop + plotHeight + marginBottom;

    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", String(height));
    svg.setAttribute("class", "bubble-svg");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label",
      `Bubble chart: metabolite counts by ${agg.groups.length} groups and functional category`);

    const mk = (tag, attrs, text) => {
      const node = document.createElementNS(NS, tag);
      for (const k in attrs) node.setAttribute(k, attrs[k]);
      if (text != null) node.textContent = text;
      return node;
    };

    // x positions — one column per group, centred in its band
    const band = plotWidth / agg.groups.length;
    const xFor = (group) => marginLeft + band * (agg.groups.indexOf(group) + 0.5);

    const useCount = S.metric === "count";
    let vMax = 0;
    for (const c of agg.cells.values()) vMax = Math.max(vMax, useCount ? c.count : c.pct);
    if (!vMax) vMax = 1;
    const radius = (v) => Math.max(rMin, rMax * Math.sqrt(v / vMax));

    // ── Facet rows ──
    let y = marginTop;
    const yOfRow = new Map();          // "l1|l2" -> y centre

    for (const facet of facets) {
      // Strip label: left-aligned in the same column as the Level-2 names, so
      // the two label tiers share a left edge and read as a hierarchy. (The R
      // theme right-aligns it over the panel; on the web the left column has
      // the room and the grouping is clearer.)
      svg.append(mk("text", {
        x: 0, y: y + stripHeight - 8,
        "text-anchor": "start", class: "facet-strip",
      }, facet.l1));
      y += stripHeight;

      // Panel background so facets read as distinct bands
      svg.append(mk("rect", {
        x: marginLeft, y, width: plotWidth, height: facet.rows.length * rowHeight,
        class: "facet-panel",
      }));

      facet.rows.forEach((l2, i) => {
        const cy = y + rowHeight * (i + 0.5);
        yOfRow.set(`${facet.l1}|${l2}`, cy);

        svg.append(mk("line", {
          x1: marginLeft, x2: marginLeft + plotWidth, y1: cy, y2: cy, class: "grid-line",
        }));
        const label = mk("text", {
          x: marginLeft - 12, y: cy + 4, "text-anchor": "end", class: "y-label",
        }, fitLabel(l2, marginLeft - 20, CHART.labelSize));
        label.append(mk("title", {}, l2));
        svg.append(label);
      });

      y += facet.rows.length * rowHeight + facetGap;
    }

    // ── Vertical group guides ──
    for (const group of agg.groups) {
      const x = xFor(group);
      svg.append(mk("line", {
        x1: x, x2: x, y1: marginTop, y2: marginTop + plotHeight - facetGap,
        class: "grid-line grid-vertical",
      }));
    }

    // ── Bubbles ──
    const bubbleLayer = mk("g", { class: "bubbles" });
    for (const cell of agg.cells.values()) {
      const cy = yOfRow.get(`${cell.l1}|${cell.l2}`);
      if (cy == null) continue;
      const cx = xFor(cell.group);
      const value = useCount ? cell.count : cell.pct;
      const r = radius(value);
      const isSelected =
        S.selected && S.selected.group === cell.group && S.selected.l2 === cell.l2;

      const g = mk("g", {
        class: "bubble" + (isSelected ? " is-selected" : ""),
        tabindex: "0",
        role: "button",
        "aria-label":
          `${cell.group}, ${cell.l2}: ${cell.count} compound${cell.count === 1 ? "" : "s"}` +
          `, ${cell.pct.toFixed(0)} percent of group. Activate to list them.`,
      });
      // Hit target larger than the mark, per the interaction guidance.
      g.append(mk("circle", { cx, cy, r: Math.max(r + 6, 12), class: "bubble-hit" }));
      g.append(mk("circle", { cx, cy, r, fill: colorFor(cell.l1), class: "bubble-mark" }));
      if (isSelected) g.append(mk("circle", { cx, cy, r: r + 4, class: "bubble-ring" }));

      g.__cell = cell;
      bubbleLayer.append(g);
    }
    svg.append(bubbleLayer);

    // ── x axis ──
    const axisY = marginTop + plotHeight - facetGap;
    svg.append(mk("line", {
      x1: marginLeft, x2: marginLeft + plotWidth, y1: axisY, y2: axisY, class: "axis-line",
    }));
    for (const group of agg.groups) {
      const x = xFor(group);
      const label = mk("text", {
        x, y: axisY + 14, class: "x-label",
        transform: `rotate(-35 ${x} ${axisY + 14})`, "text-anchor": "end",
      }, group);
      // With secondaries on, groupTotals counts ASSIGNMENTS, not compounds —
      // say both rather than mislabel one as the other.
      const nAssign = agg.groupTotals.get(group);
      const nCmpd = agg.groupCompounds.get(group);
      label.append(mk("title", {}, S.secondary && nAssign !== nCmpd
        ? `${group}: ${nCmpd} compounds, ${nAssign} function assignments`
        : `${group}: ${nCmpd} compounds`));
      svg.append(label);
    }

    return { svg, height };
  }

  function renderLegend(agg) {
    const wrap = el("div", "chart-legend");

    const colors = el("div", "legend-block");
    colors.append(el("div", "legend-title", "Primary function (Level 1)"));
    const swatches = el("div", "legend-items");
    for (const facet of agg.facets) {
      if (!facet.rows.length) continue;
      const item = el("span", "legend-item");
      const dot = el("span", "legend-dot");
      dot.style.background = colorFor(facet.l1);
      item.append(dot, el("span", null, facet.l1));
      swatches.append(item);
    }
    colors.append(swatches);
    wrap.append(colors);

    // Size legend: bubble AREA encodes the value, so the circles here use the
    // same sqrt scale rather than evenly-spaced radii.
    const useCount = S.metric === "count";
    let vMax = 0;
    for (const c of agg.cells.values()) vMax = Math.max(vMax, useCount ? c.count : c.pct);
    const breaks = sizeBreaks(Math.round(vMax) || 1);

    const sizes = el("div", "legend-block");
    sizes.append(el("div", "legend-title", useCount ? "Metabolite count" : "% within group"));
    const sizeItems = el("div", "legend-items");
    for (const b of breaks) {
      const r = Math.max(CHART.rMin, CHART.rMax * Math.sqrt(b / (vMax || 1)));
      const item = el("span", "legend-item");
      item.innerHTML =
        `<svg width="${CHART.rMax * 2 + 4}" height="${CHART.rMax * 2 + 4}" aria-hidden="true">` +
        `<circle cx="${CHART.rMax + 2}" cy="${CHART.rMax + 2}" r="${r}" class="legend-bubble"/></svg>`;
      item.append(el("span", null, useCount ? String(b) : `${b}%`));
      sizeItems.append(item);
    }
    sizes.append(sizeItems);
    wrap.append(sizes);

    return wrap;
  }

  // Table view (accessibility relief + screen readers) =================
  function renderTable(agg) {
    const wrap = el("div", "table-view");
    const table = el("table", "count-table");

    const thead = el("thead");
    const hr = el("tr");
    hr.append(el("th", null, "Level 1"), el("th", null, "Level 2"));
    for (const group of agg.groups) hr.append(el("th", "num", group));
    thead.append(hr);
    table.append(thead);

    const tbody = el("tbody");
    for (const facet of agg.facets) {
      for (const l2 of facet.rows) {
        const tr = el("tr");
        const l1cell = el("td");
        const dot = el("span", "legend-dot");
        dot.style.background = colorFor(facet.l1);
        l1cell.append(dot, document.createTextNode(" " + facet.l1));
        tr.append(l1cell, el("td", null, l2));
        for (const group of agg.groups) {
          const cell = agg.cells.get(cellKey(group, l2));
          const value = !cell ? "" :
            S.metric === "count" ? String(cell.count) : `${cell.pct.toFixed(1)}%`;
          tr.append(el("td", "num", value));
        }
        tbody.append(tr);
      }
    }
    table.append(tbody);

    // The column total is the sum of the cells above it, which is assignments
    // once secondaries are counted. Relabelled so the row header matches what
    // the numbers actually are; the compound count gets its own row.
    const foot = el("tr", "total-row");
    foot.append(el("td", null, ""),
                el("td", null, S.secondary ? "Total assignments" : "Total compounds"));
    for (const group of agg.groups) foot.append(el("td", "num", String(agg.groupTotals.get(group))));
    tbody.append(foot);

    if (S.secondary) {
      const foot2 = el("tr", "total-row");
      foot2.append(el("td", null, ""), el("td", null, "Distinct compounds"));
      for (const group of agg.groups) {
        foot2.append(el("td", "num", String(agg.groupCompounds.get(group) || 0)));
      }
      tbody.append(foot2);
    }

    wrap.append(table);
    return wrap;
  }

  // Export helpers ==========================================
  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime || "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const csvCell = (v) => {
    const s = String(v == null ? "" : v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const toCSV = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";

  const stamp = () => new Date().toISOString().slice(0, 10);

  /** Caption recording exactly which subset produced the figure. */
  function captionText(agg, matched) {
    const conf = { "high-medium": "High + Medium", all: "All (incl. Low)", high: "High only" }[S.confidence];
    return (
      `RhizoFunc — ${matched.plotted.length} compounds across ${agg.groups.length} groups. ` +
      `Confidence: ${conf}. Size: ${S.metric === "count" ? "metabolite count" : "% within group"}. ` +
      // A figure counting compounds twice must say so, or it misreports its own n.
      (S.secondary
        ? "Primary and secondary function assignments (a compound with both is counted in each). "
        : "Primary function assignment only. ") +
      (S.groupCol < 0 ? "Ungrouped. " : `Group column: "${S.headers[S.groupCol]}". `) +
      `Atlas built ${R.state.meta.generated}.`
    );
  }

  /**
   * Serialise the live chart as a standalone SVG.
   *
   * A detached SVG has no access to the page stylesheet, so the rules that
   * style it are inlined; font-family names IBM Plex Sans first, for machines
   * that have it installed, then a portable stack, because the webfont itself
   * will not resolve outside the browser.
   */
  function exportSVG(agg, matched) {
    const live = document.querySelector(".bubble-svg");
    if (!live) return;
    const clone = live.cloneNode(true);
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.querySelectorAll(".bubble-hit").forEach((n) => n.remove());

    const style = document.createElementNS("http://www.w3.org/2000/svg", "style");
    style.textContent = `
      text { font-family: "IBM Plex Sans", Helvetica, Arial, sans-serif; fill: #202120; }
      .facet-strip { font-size: 13px; font-weight: 700; }
      .y-label { font-size: 13px; }
      .x-label { font-size: 13px; }
      /* No background is emitted, so the exported figure drops onto whatever
         the manuscript uses. The bubble stroke stays white: that is what
         separates overlapping marks on a white page. */
      .facet-panel { fill: none; }
      .grid-line { stroke: #dcdcd8; stroke-width: 1; }
      .grid-vertical { stroke: #e8e8e4; }
      .axis-line { stroke: #202120; stroke-width: 1; }
      .bubble-mark { stroke: #ffffff; stroke-width: 1; }
      .bubble-ring { fill: none; stroke: #202120; stroke-width: 1.5; }
    `;
    clone.insertBefore(style, clone.firstChild);

    // Caption as a trailing text line inside the exported figure.
    const vb = clone.getAttribute("viewBox").split(/\s+/).map(Number);
    clone.setAttribute("viewBox", `0 0 ${vb[2]} ${vb[3] + 26}`);
    clone.setAttribute("height", String(vb[3] + 26));
    const cap = document.createElementNS("http://www.w3.org/2000/svg", "text");
    cap.setAttribute("x", "4");
    cap.setAttribute("y", String(vb[3] + 18));
    cap.setAttribute("style", "font-size:10px;fill:#8f8f8f");
    cap.textContent = captionText(agg, matched);
    clone.append(cap);

    const svgText = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      new XMLSerializer().serializeToString(clone);
    download(`rhizofunc-bubble-${stamp()}.svg`, svgText, "image/svg+xml;charset=utf-8");
  }

  function exportCounts(agg) {
    const rows = [["Group", "Func_level_1", "Func_level_2", "count", "pct_in_group",
                   "includes_secondary"]];
    for (const facet of agg.facets) {
      for (const l2 of facet.rows) {
        for (const group of agg.groups) {
          const cell = agg.cells.get(cellKey(group, l2));
          if (cell) rows.push([group, facet.l1, l2, cell.count, cell.pct.toFixed(2),
                               S.secondary ? "yes" : "no"]);
        }
      }
    }
    download(`rhizofunc-counts-${stamp()}.csv`, toCSV(rows), "text/csv;charset=utf-8");
  }

  function exportMatched(matched) {
    const rows = [["Input_ID", "Group", "Compound", "PubChem_CID",
                   "Func_level_1", "Func_level_2",
                   "Func_level_1_secondary", "Func_level_2_secondary",
                   "Confidence", "Atlas_URL"]];
    const base = location.href.split("#")[0];
    for (const rec of matched.plotted) {
      rows.push([rec.id, rec.group, rec.entry.n, rec.entry.c,
                 rec.entry.l1, rec.entry.l2,
                 rec.entry.l1b || "", rec.entry.l2b || "",
                 rec.entry.q, `${base}#/c/${rec.entry.s}`]);
    }
    download(`rhizofunc-matched-${stamp()}.csv`, toCSV(rows), "text/csv;charset=utf-8");
  }

  function exportUnmatched(matched) {
    const rows = [["Input_ID", "Group"]];
    for (const rec of matched.unmatched) rows.push([rec.id, rec.group]);
    download(`rhizofunc-unmatched-${stamp()}.csv`, toCSV(rows), "text/csv;charset=utf-8");
  }

  // Page ==========================================
  const EXAMPLE_CSV = `compound,group
Soyasaponin I,Legume
Betaine,Grass
Genistein,Legume
Daidzein,Legume
Sinapic Acid,Brassica
Glucobrassicin,Brassica
Scopoletin,Grass
Benzaldehyde,Grass
3-Hydroxybutyric Acid,Legume
5-Aminovaleric acid,Grass
Indole-3-acetic acid,Legume
Salicylic acid,Brassica
`;

  function renderBatch(view) {
    if (!S) S = freshState();
    view.innerHTML = "";

    // Same `.back` affordance every other view has. Labelled for the destination
    // rather than "Search", so it reads as the sibling mode of this page rather
    // than as an undo.
    const back = el("a", "back", "← Simple search");
    back.href = "#/";
    view.append(back);

    const head = el("div", "prose");
    head.append(el("h1", null, "Batch search"));
    const lede = el("p");
    lede.textContent =
      "Upload a table of compounds, each labelled with a group — a species, a " +
      "functional group, a treatment, anything — and see how rhizosphere function " +
      "is distributed across those groups. Nothing is uploaded anywhere: the file " +
      "is read in your browser and never leaves it.";
    head.append(lede);
    view.append(head);

    view.append(renderInput());
    if (S.rows.length) view.append(renderResults());
    document.title = "Batch search — RhizoFunc";
  }

  function renderInput() {
    const wrap = el("section", "batch-input");

    const drop = el("div", "dropzone");
    drop.innerHTML =
      "<strong>Drop a CSV or TSV here</strong>" +
      "<span>two columns: a compound identifier (name, synonym or PubChem CID) and a group</span>";

    const actions = el("div", "dropzone-actions");
    const picker = el("input");
    picker.type = "file";
    picker.accept = ".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain";
    picker.id = "batch-file";
    picker.className = "visually-hidden";
    const pickLabel = el("label", "btn", "Choose a file");
    pickLabel.setAttribute("for", "batch-file");
    const exampleBtn = el("button", "btn secondary", "Try example data");
    actions.append(pickLabel, picker, exampleBtn);
    drop.append(actions);
    wrap.append(drop);

    picker.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) readFile(file);
    });
    exampleBtn.addEventListener("click", () => ingest(EXAMPLE_CSV, "example-data.csv"));

    ["dragenter", "dragover"].forEach((evt) =>
      drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.add("is-over"); }));
    ["dragleave", "drop"].forEach((evt) =>
      drop.addEventListener(evt, (e) => { e.preventDefault(); drop.classList.remove("is-over"); }));
    drop.addEventListener("drop", (e) => {
      const file = e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) readFile(file);
    });

    if (S.fileName) {
      const loaded = el("p", "result-meta");
      loaded.textContent = `Loaded ${S.fileName} — ${S.rows.length} rows`;
      wrap.append(loaded);
      wrap.append(renderColumnMapping());
    }
    return wrap;
  }

  function readFile(file) {
    const reader = new FileReader();
    reader.onload = () => ingest(String(reader.result), file.name);
    reader.onerror = () => alert("Could not read that file.");
    reader.readAsText(file);
  }

  function ingest(text, fileName) {
    const parsed = parseCSV(text);
    if (parsed.rows.length === 0 || parsed.headers.length < 1) {
      S = freshState();
      alert("That file needs at least one column of compound identifiers and one data row.");
      return rerender();
    }
    const keep = { confidence: S.confidence, metric: S.metric, view: S.view,
                   secondary: S.secondary };
    S = Object.assign(freshState(), keep);
    S.headers = parsed.headers;
    S.rows = parsed.rows;
    S.fileName = fileName;

    const lookup = buildLookup();
    const det = autoDetectColumns(parsed.headers, parsed.rows, lookup);
    S.idCol = det.idCol;
    S.groupCol = det.groupCol;
    rerender();
  }

  function renderColumnMapping() {
    const wrap = el("div", "col-map");
    const mkSelect = (label, selected, onChange, allowNone) => {
      const field = el("label", "col-field");
      field.append(el("span", "col-label", label));
      const sel = el("select");
      if (allowNone) {
        const none = el("option", null, "(none — treat as one group)");
        none.value = "-1";
        if (selected < 0) none.selected = true;
        sel.append(none);
      }
      S.headers.forEach((h, i) => {
        const opt = el("option", null, h);
        opt.value = String(i);
        if (i === selected) opt.selected = true;
        sel.append(opt);
      });
      sel.addEventListener("change", (e) => { onChange(Number(e.target.value)); rerender(); });
      field.append(sel);
      return field;
    };
    wrap.append(mkSelect("Compound column", S.idCol, (v) => { S.idCol = v; }, false));
    wrap.append(mkSelect("Group column", S.groupCol,
      (v) => { S.groupCol = v; S.selected = null; }, true));
    return wrap;
  }

  function renderResults() {
    const wrap = el("section", "batch-results");
    const matched = classify();
    const agg = aggregate(matched.plotted);

    // ── Summary of every bucket, so no uploaded row vanishes silently ──
    const summary = el("div", "batch-summary");
    const total = S.rows.length;
    const line = el("p", "summary-line");
    line.textContent =
      `${matched.plotted.length} of ${total} rows plotted` +
      (matched.duplicateRows
        ? ` · ${matched.duplicateRows} duplicate row${matched.duplicateRows === 1 ? "" : "s"} collapsed`
        : "");
    summary.append(line);

    const bullets = el("ul", "summary-buckets");
    const bucket = (n, text, detail) => {
      if (!n) return;
      const li = el("li");
      li.append(el("strong", null, String(n)), document.createTextNode(" " + text));
      if (detail) li.append(detail);
      bullets.append(li);
    };
    bucket(matched.negatives.length, "assessed — no rhizosphere function found");
    bucket(matched.belowConf.length, "below the confidence threshold (change it below to include)");
    if (matched.unmatched.length) {
      const li = el("li");
      li.append(el("strong", null, String(matched.unmatched.length)),
                document.createTextNode(" not in the atlas "));
      const toggle = el("button", "linkish", "list them");
      const list = el("div", "unmatched-list");
      list.hidden = true;
      const names = [...new Set(matched.unmatched.map((u) => u.id))];
      names.slice(0, 300).forEach((n) => {
        // `#/q/<term>` — the `q` segment matters: with a bare `#/<term>` the
        // compound lands in the router's *view* slot, which is why the search
        // used to open with an empty box. An anchor rather than a click
        // handler, so a chip can also be opened in a new tab.
        const item = el("a", "unmatched-chip");
        item.href = `#/q/${encodeURIComponent(n)}`;
        item.textContent = n;
        item.title = "Search this compound to request classification";
        list.append(item);
      });
      if (names.length > 300) list.append(el("span", "hit-why", `…and ${names.length - 300} more`));
      toggle.addEventListener("click", () => {
        list.hidden = !list.hidden;
        toggle.textContent = list.hidden ? "list them" : "hide";
      });
      li.append(toggle);
      bullets.append(li);
      bullets.append(list);
    }
    summary.append(bullets);
    wrap.append(summary);

    if (!matched.plotted.length) {
      const empty = el("div", "empty");
      empty.append(el("h2", null, "Nothing to plot"));
      const why = el("p");
      why.textContent = matched.belowConf.length
        ? "Every matched compound fell below the confidence threshold. Switch to " +
          "\"All confidence\" below to include them."
        : "None of these compounds have an assigned rhizosphere function in the atlas yet.";
      empty.append(why);
      wrap.append(renderControls(agg, matched));
      wrap.append(empty);
      return wrap;
    }

    wrap.append(renderControls(agg, matched));

    // Chart on the left, selected-compound panel on the right. The panel's
    // width is reserved even when nothing is selected, so choosing a bubble
    // never reflows the chart underneath the cursor.
    const layout = el("div", "chart-layout");
    const main = el("div", "chart-main");

    const figure = el("figure", "chart-figure");
    if (S.view === "chart") {
      const chartBox = el("div", "chart-box");
      const { svg } = drawChart(agg, chartWidth());
      chartBox.append(svg);
      figure.append(chartBox, renderLegend(agg));
      main.append(figure);
      // Wired synchronously. The focus handler calls getBoundingClientRect only
      // when a bubble is actually focused, long after insertion, so deferring
      // this bought nothing and left a window in which clicks did nothing.
      wireChart(svg);
    } else {
      figure.append(renderTable(agg));
      main.append(figure);
    }
    const cap = el("figcaption", "chart-caption");
    cap.textContent = captionText(agg, matched);
    figure.append(cap);

    const side = el("aside", "drilldown-side");
    side.id = "drilldown";
    layout.append(main, side);
    wrap.append(layout);

    if (S.selected) renderDrilldown(side, agg);
    else renderDrillPlaceholder(side);

    return wrap;
  }

  function renderControls(agg, matched) {
    const bar = el("div", "chart-controls");

    const group = (label, options, current, onPick) => {
      const g = el("div", "control-group");
      g.append(el("span", "control-label", label));
      const seg = el("div", "segmented");
      for (const [value, text] of options) {
        const btn = el("button", "seg-btn" + (value === current ? " is-on" : ""), text);
        btn.addEventListener("click", () => { onPick(value); rerender(); });
        seg.append(btn);
      }
      g.append(seg);
      return g;
    };

    bar.append(group("Size", [["count", "Count"], ["pct", "% of group"]], S.metric,
      (v) => { S.metric = v; }));
    bar.append(group("Confidence",
      [["high-medium", "High + Medium"], ["all", "All"], ["high", "High only"]],
      S.confidence, (v) => { S.confidence = v; S.selected = null; }));
    // Clearing the selection matters: the selected cell may not exist in the
    // other mode, which would leave the side panel showing a stale count.
    bar.append(group("Function", [["primary", "Primary only"], ["both", "+ Secondary"]],
      S.secondary ? "both" : "primary",
      (v) => { S.secondary = v === "both"; S.selected = null; }));
    bar.append(group("View", [["chart", "Chart"], ["table", "Table"]], S.view,
      (v) => { S.view = v; }));

    const exports = el("div", "control-group export-group");
    exports.append(el("span", "control-label", "Export"));
    const row = el("div", "export-buttons");
    const addBtn = (text, title, fn) => {
      const b = el("button", "btn secondary small", text);
      b.title = title;
      b.addEventListener("click", fn);
      row.append(b);
    };
    addBtn("PDF", "Opens your print dialog — choose \"Save as PDF\" for a vector figure",
      () => window.print());
    addBtn("SVG", "Vector figure for Illustrator or Inkscape", () => exportSVG(agg, matched));
    addBtn("Counts", "The numbers behind the chart", () => exportCounts(agg));
    addBtn("Matched", "Every plotted compound with its function and atlas link",
      () => exportMatched(matched));
    if (matched.unmatched.length) {
      addBtn("Unmatched", "Identifiers not found in the atlas", () => exportUnmatched(matched));
    }
    exports.append(row);
    bar.append(exports);

    return bar;
  }

  // Interaction ==========================================
  let tooltip = null;
  function ensureTooltip() {
    if (!tooltip) {
      tooltip = el("div", "chart-tooltip");
      tooltip.hidden = true;
      document.body.append(tooltip);
    }
    return tooltip;
  }

  function wireChart(svg, resultsWrap) {
    const tip = ensureTooltip();

    const show = (cell, evt) => {
      tip.innerHTML = "";
      tip.append(el("div", "tip-title", cell.group));
      tip.append(el("div", "tip-l2", cell.l2));
      tip.append(el("div", "tip-l1", cell.l1));
      const n = el("div", "tip-value");
      n.textContent =
        `${cell.count} compound${cell.count === 1 ? "" : "s"} · ${cell.pct.toFixed(0)}% of group`;
      tip.append(n);
      tip.append(el("div", "tip-hint", "Click to list them"));
      tip.hidden = false;
      place(evt);
    };
    const place = (evt) => {
      const pad = 14;
      const rect = tip.getBoundingClientRect();
      let x = evt.clientX + pad;
      let y = evt.clientY + pad;
      if (x + rect.width > window.innerWidth - 8) x = evt.clientX - rect.width - pad;
      if (y + rect.height > window.innerHeight - 8) y = evt.clientY - rect.height - pad;
      tip.style.left = `${x}px`;
      tip.style.top = `${y}px`;
    };
    const hide = () => { tip.hidden = true; };

    svg.querySelectorAll(".bubble").forEach((g) => {
      const cell = g.__cell;
      g.addEventListener("mouseenter", (e) => show(cell, e));
      g.addEventListener("mousemove", place);
      g.addEventListener("mouseleave", hide);
      g.addEventListener("focus", (e) => {
        const box = g.getBoundingClientRect();
        show(cell, { clientX: box.left + box.width / 2, clientY: box.top });
      });
      g.addEventListener("blur", hide);
      g.addEventListener("click", () => { hide(); select(cell); });
      g.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); hide(); select(cell); }
      });
    });

    function select(cell) {
      S.selected = { group: cell.group, l2: cell.l2 };
      rerender();
      const node = document.getElementById("drilldown");
      // Guarded: scrollIntoView is convenience, never a prerequisite for the
      // list appearing. An environment without it must not break selection.
      if (node && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    }
  }

  /** Shown in the side panel before anything is picked, so it isn't dead space. */
  function renderDrillPlaceholder(container) {
    container.innerHTML = "";
    const box = el("div", "drill-placeholder");
    box.append(el("div", "drill-placeholder-title", "No bubble selected"));
    const p = el("p");
    p.textContent =
      "Select a bubble to list the compounds behind it, each linking to its " +
      "function card.";
    box.append(p);
    container.append(box);
  }

  function renderDrilldown(container, agg) {
    const cell = agg.cells.get(cellKey(S.selected.group, S.selected.l2));
    container.innerHTML = "";
    if (!cell) return renderDrillPlaceholder(container);

    const head = el("div", "drill-head");
    const title = el("div");
    title.append(el("div", "drill-l2", cell.l2));
    const sub = el("div", "drill-sub");
    // The group is only meaningful when the upload actually had groups.
    const groupBit = S.groupCol < 0 ? "" : `${cell.group} · `;
    const pctBit = S.groupCol < 0 ? "" : ` · ${cell.pct.toFixed(0)}% of this group`;
    sub.textContent =
      `${groupBit}${cell.l1} · ${cell.count} compound${cell.count === 1 ? "" : "s"}${pctBit}`;
    title.append(sub);
    const close = el("button", "linkish", "Close");
    close.addEventListener("click", () => { S.selected = null; rerender(); });
    head.append(title, close);
    container.append(head);

    // hitRow() from app.js: gives card links and low-confidence tinting free.
    // Entries arrive wrapped as {entry, secondary} so a compound listed here
    // under its SECONDARY function can say so — otherwise the panel would imply
    // the category is the compound's primary call.
    // Split rather than interleave: compounds whose PRIMARY call is this
    // category come first, then a labelled separator, then the ones counted here
    // only because it is their secondary. Mixing them would put a weaker
    // membership above a stronger one purely on confidence.
    const byConfidence = (a, b) => {
      const order = { High: 0, Medium: 1, Low: 2 };
      return (order[a.entry.q] ?? 3) - (order[b.entry.q] ?? 3)
        || a.entry.n.localeCompare(b.entry.n);
    };
    const primary = cell.compounds.filter((x) => !x.secondary).sort(byConfidence);
    const secondary = cell.compounds.filter((x) => x.secondary).sort(byConfidence);

    for (const item of primary) container.append(R.hitRow(item.entry, ""));

    if (secondary.length) {
      const rule = el("div", "drill-divider");
      rule.append(el("span", null,
        `Included from secondary function · ${secondary.length} compound` +
        (secondary.length === 1 ? "" : "s")));
      container.append(rule);

      // No extra "primary function" line: hitRow() already prints the
      // compound's own l2 · l1, which IS its primary call, so restating it
      // duplicated what the row showed one line above.
      for (const item of secondary) {
        const row = R.hitRow(item.entry, "");
        row.classList.add("is-secondary");
        container.append(row);
      }
    }
  }

  function rerender() {
    const view = document.getElementById("view");
    if (view && location.hash.replace(/^#\/?/, "").split("/")[0] === "batch") renderBatch(view);
  }

  // Escape clears a selected bubble. Registered once at module load rather than
  // per-render: a { once: true } listener would be consumed by the first
  // keystroke of any kind, not by the first Escape.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && S && S.selected) { S.selected = null; rerender(); }
  });

  R.renderBatch = renderBatch;

  window.__rfBatch = {
    L1_COLORS, L1_FALLBACK, CONFIDENCE_SETS,
    parseCSV, parseDelimited, sniffDelimiter,
    buildLookup, lookupOne, autoDetectColumns, classify, aggregate,
    freshState, sizeBreaks, cellKey,
    getState: () => S,
    setState: (next) => { S = next; },
  };
})();
