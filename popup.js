/* Broken Link Guard — popup.js (MV3, zero innerHTML, honest CORS) v1.0.3 */
"use strict";

const MAX_LINKS = 200;
const CONCURRENCY = 6;
const TIMEOUT_MS = 10000;
const PER_HOST_CONCURRENCY = 3;
const PER_HOST_STAGGER_MS = 200;

let scanResults = null; // { total, broken, rateLimited, unverified, ok, items: [{url, status, label}] }

function setStatus(msg) {
  const el = document.getElementById("status");
  el.textContent = msg;
}

function buildSummary(results) {
  const bar = document.getElementById("summary-bar");
  while (bar.firstChild) bar.removeChild(bar.firstChild); // safe DOM clear
  bar.hidden = false;

  const defs = [
    { cls: "total",        n: results.total,       lbl: "Total" },
    { cls: "broken",       n: results.broken,      lbl: "Broken" },
    { cls: "rate-limited", n: results.rateLimited, lbl: "Rate-limited" },
    { cls: "unverified",   n: results.unverified,  lbl: "Unverified" },
    { cls: "ok",           n: results.ok,          lbl: "OK" },
  ];
  for (const d of defs) {
    const box = document.createElement("div");
    box.className = "stat-box " + d.cls;
    const nEl = document.createElement("div");
    nEl.className = "n";
    nEl.textContent = String(d.n);
    const lEl = document.createElement("div");
    lEl.className = "label";
    lEl.textContent = d.lbl;
    box.appendChild(nEl);
    box.appendChild(lEl);
    bar.appendChild(box);
  }
}

function buildBrokenList(items) {
  const list = document.getElementById("broken-list");
  while (list.firstChild) list.removeChild(list.firstChild); // safe DOM clear
  if (items.length === 0) { list.hidden = true; return; }
  list.hidden = false;
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "link-row";
    const badge = document.createElement("span");
    if (item.label === "broken") {
      badge.className = "status-badge badge-broken";
      badge.textContent = item.status || "BROKEN";
    } else if (item.label === "rate-limited") {
      badge.className = "status-badge badge-rate-limited";
      badge.textContent = "Rate-limited / bot-protected";
    } else {
      badge.className = "status-badge badge-unverified";
      badge.textContent = item.status || "UNVERIFIED";
    }
    const urlEl = document.createElement("span");
    urlEl.className = "url-text";
    urlEl.textContent = item.url;
    row.appendChild(badge);
    row.appendChild(urlEl);
    list.appendChild(row);
  }
}

function extractHost(url) {
  try { return new URL(url).hostname; } catch (e) { return url; }
}

function isAntiBotResponse(res) {
  if (res.status === 503) return true;
  if (res.status === 403) return true;
  return false;
}

async function checkUrl(url, st) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let res = await fetch(url, { method: "HEAD", signal: controller.signal, mode: "cors", credentials: "omit" });
    clearTimeout(tid);

    if (res.status === 429) {
      st.blocked = true;
      return { url, status: "429", label: "rate-limited" };
    }
    if (isAntiBotResponse(res)) {
      st.blocked = true;
      return { url, status: String(res.status), label: "rate-limited" };
    }

    if (res.status === 405 || res.status === 501) {
      const c2 = new AbortController();
      const t2 = setTimeout(() => c2.abort(), TIMEOUT_MS);
      res = await fetch(url, { method: "GET", signal: c2.signal, mode: "cors", credentials: "omit" });
      clearTimeout(t2);
      if (res.status === 429) {
        st.blocked = true;
        return { url, status: "429", label: "rate-limited" };
      }
      if (isAntiBotResponse(res)) {
        st.blocked = true;
        return { url, status: String(res.status), label: "rate-limited" };
      }
    }

    if (res.type === "opaque") return { url, status: "CORS", label: "unverified" };
    if (res.ok) return { url, status: String(res.status), label: "ok" };
    if (res.status === 404 || res.status === 410) return { url, status: String(res.status), label: "broken" };
    return { url, status: String(res.status), label: "unverified" };
  } catch (err) {
    clearTimeout(tid);
    if (err && err.message && err.message.toLowerCase().includes("cors")) {
      return { url, status: "CORS", label: "unverified" };
    }
    if (err && err.name === "AbortError") return { url, status: "TIMEOUT", label: "unverified" };
    return { url, status: "UNVERIFIABLE", label: "unverified" };
  }
}

// Stagger lock: ensures at most one concurrent dispatch slot is awaited at a time per host.
// Returns a function that, when called, waits for the stagger interval then proceeds.
function makeStaggerLock() {
  let tail = Promise.resolve();
  return function acquireSlot() {
    const slot = tail.then(() => new Promise((r) => setTimeout(r, PER_HOST_STAGGER_MS)));
    tail = slot;
    return slot;
  };
}

async function runHost(host, urls, onItemDone) {
  // Per-host state: blocked flag for rate-limit/anti-bot
  const st = { active: 0, lastDispatch: 0, blocked: false };
  const stagger = makeStaggerLock();
  const results = [];
  const queue = [...urls];

  async function worker() {
    while (queue.length > 0) {
      if (st.blocked) {
        while (queue.length > 0) {
          const url = queue.shift();
          results.push({ url, status: "SKIPPED", label: "rate-limited" });
          if (onItemDone) onItemDone();
        }
        break;
      }

      const url = queue.shift();
      if (!url) break;

      // Wait for a stagger slot — serializes dispatch timing across workers for this host
      await stagger();
      if (st.blocked) {
        results.push({ url, status: "SKIPPED", label: "rate-limited" });
        if (onItemDone) onItemDone();
        while (queue.length > 0) {
          const remaining = queue.shift();
          results.push({ url: remaining, status: "SKIPPED", label: "rate-limited" });
          if (onItemDone) onItemDone();
        }
        break;
      }

      st.lastDispatch = Date.now();
      st.active++;
      const r = await checkUrl(url, st);
      st.active--;
      results.push(r);
      if (onItemDone) onItemDone();

      if (st.blocked) {
        while (queue.length > 0) {
          const remaining = queue.shift();
          results.push({ url: remaining, status: "SKIPPED", label: "rate-limited" });
          if (onItemDone) onItemDone();
        }
        break;
      }
    }
  }

  // Per-host concurrency cap: at most PER_HOST_CONCURRENCY concurrent requests per host
  const numWorkers = Math.min(PER_HOST_CONCURRENCY, urls.length);
  const workers = [];
  for (let i = 0; i < numWorkers; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

async function runChecks(links) {
  const results = { total: links.length, broken: 0, rateLimited: 0, unverified: 0, ok: 0, items: [] };
  let done = 0;
  // Live progress: called once per finished link (checked or skipped) so the counter advances during the scan
  const onItemDone = () => {
    done++;
    setStatus("Checking " + done + " / " + results.total + "...");
  };

  // Group links by host for per-host concurrency and stagger; cross-domain checks stay parallel
  const byHost = new Map();
  for (const url of links) {
    const h = extractHost(url);
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(url);
  }

  // Run all hosts in parallel (cross-domain checks stay parallel)
  const allHostResults = await Promise.all([...byHost.entries()].map(([h, urls]) => runHost(h, urls, onItemDone)));

  // Flatten and tally results
  for (const hostResults of allHostResults) {
    for (const r of hostResults) {
      if (r.label === "broken") {
        results.broken++;
        results.items.push(r);
      } else if (r.label === "rate-limited") {
        results.rateLimited++;
        results.items.push(r);
      } else if (r.label === "unverified") {
        results.unverified++;
        results.items.push(r);
      } else {
        results.ok++;
      }
    }
  }

  return results;
}

document.addEventListener("DOMContentLoaded", function() {
  // Set funnel CTA href — C1 fix: no page-derived parameters; plain ?ref=chrome-ext only
  const funnelLink = document.getElementById("funnel-link");
  funnelLink.href = "https://brokenlinkguard.com/?ref=chrome-ext";

  document.getElementById("check-btn").addEventListener("click", async function() {
    const btn = document.getElementById("check-btn");
    btn.disabled = true;
    setStatus("Extracting links...");
    tessaraHideConversionUi();
    document.getElementById("summary-bar").hidden = true;
    document.getElementById("broken-list").hidden = true;
    document.getElementById("action-bar").hidden = true;

    let links = [];
    let scannedPageUrl = "";
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      scannedPageUrl = (tab && typeof tab.url === "string") ? tab.url : "";
      if (!tab || !tab.id) { setStatus("No active tab found."); btn.disabled = false; return; }
      const injResults = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function extractLinks(maxLinks) {
          const seen = new Set();
          const out = [];
          const anchors = document.querySelectorAll("a[href]");
          for (const a of anchors) {
            const href = a.href;
            if (!href || seen.has(href)) continue;
            if (!href.startsWith("http://") && !href.startsWith("https://")) continue;
            seen.add(href);
            out.push(href);
            if (out.length >= maxLinks) break;
          }
          return out;
        },
        args: [MAX_LINKS]
      });
      links = (injResults && injResults[0] && injResults[0].result) ? injResults[0].result : [];
    } catch (err) {
      setStatus("Cannot access this page. Try a regular http/https page.");
      btn.disabled = false;
      return;
    }

    if (links.length === 0) {
      setStatus("No HTTP/HTTPS links found on this page.");
      btn.disabled = false;
      return;
    }

    setStatus("Checking 0 / " + links.length + "...");
    scanResults = await runChecks(links);
    buildSummary(scanResults);
    const badItems = scanResults.items.filter(function(x) { return x.label === "broken" || x.label === "rate-limited" || x.label === "unverified"; });
    buildBrokenList(badItems);
    if (badItems.length > 0) {
      document.getElementById("action-bar").hidden = false;
    }
    setStatus("Done. " + scanResults.broken + " broken, " + scanResults.rateLimited + " rate-limited, " + scanResults.unverified + " unverified.");
    btn.disabled = false;
    // Conversion standard: successful scan with results shown (not awaited, never blocks the scan)
    tessaraOnScanSuccess(scannedPageUrl);
  });

  document.getElementById("highlight-btn").addEventListener("click", async function() {
    if (!scanResults) { setStatus("Run a check first."); return; }
    const targets = scanResults.items
      .filter(function(x) { return x.label === "broken" || x.label === "rate-limited" || x.label === "unverified"; })
      .map(function(x) { return { url: x.url, label: x.label, status: x.status || "" }; });
    if (!targets.length) { setStatus("Nothing to highlight: no broken, rate-limited, or unverified links."); return; }
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) { setStatus("No active tab found."); return; }
      const inj = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function highlightLinks(items) {
          function norm(u) {
            try {
              var x = new URL(u, document.baseURI);
              x.hash = "";
              var path = x.pathname;
              if (path.length > 1 && path.charAt(path.length - 1) === "/") path = path.slice(0, -1);
              return x.protocol + "//" + x.host.toLowerCase() + path + x.search;
            } catch (e) {
              return String(u).split("#")[0];
            }
          }
          var old = document.querySelectorAll("[data-blg-badge]");
          for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
          var prev = document.querySelectorAll("a[data-blg-highlighted]");
          for (var j = 0; j < prev.length; j++) {
            var pa = prev[j];
            pa.style.outline = pa.dataset.blgPrevOutline || "";
            pa.style.outlineOffset = pa.dataset.blgPrevOutlineOffset || "";
            pa.style.backgroundColor = pa.dataset.blgPrevBg || "";
            delete pa.dataset.blgHighlighted;
            delete pa.dataset.blgPrevOutline;
            delete pa.dataset.blgPrevOutlineOffset;
            delete pa.dataset.blgPrevBg;
          }
          var map = new Map();
          for (var k = 0; k < items.length; k++) {
            var key = norm(items[k].url);
            if (!map.has(key) || items[k].label === "broken") map.set(key, items[k]);
          }
          var counts = { broken: 0, rateLimited: 0, unverified: 0, anchors: 0 };
          var anchors = document.querySelectorAll("a[href]");
          for (var n = 0; n < anchors.length; n++) {
            var a = anchors[n];
            var raw = a.getAttribute("href") || "";
            if (/^\s*(mailto:|tel:|javascript:)/i.test(raw)) continue;
            var hit = map.get(norm(a.href));
            if (!hit) continue;
            var color = hit.label === "broken" ? "#dc2626" : (hit.label === "rate-limited" ? "#7c3aed" : "#d97706");
            a.dataset.blgPrevOutline = a.style.outline || "";
            a.dataset.blgPrevOutlineOffset = a.style.outlineOffset || "";
            a.dataset.blgPrevBg = a.style.backgroundColor || "";
            a.style.outline = "3px solid " + color;
            a.style.outlineOffset = "2px";
            a.style.backgroundColor = hit.label === "broken" ? "rgba(220,38,38,0.15)" : (hit.label === "rate-limited" ? "rgba(124,58,237,0.15)" : "rgba(217,119,6,0.18)");
            a.dataset.blgHighlighted = hit.label;
            var badge = document.createElement("sup");
            badge.setAttribute("data-blg-badge", hit.label);
            badge.textContent = hit.label === "broken" ? "BROKEN" : (hit.label === "rate-limited" ? "RATE-LIMITED" : "UNVERIFIED");
            if (hit.status) badge.title = hit.status;
            badge.style.cssText = "display:inline-block;margin-left:3px;padding:1px 5px;border-radius:3px;font:700 10px/1.3 sans-serif;color:#fff;background:" + color + ";vertical-align:super;letter-spacing:.02em;width:max-content;max-width:max-content;align-self:flex-start;justify-self:start;flex:0 0 auto;";
            a.insertAdjacentElement("afterend", badge);
            counts.anchors++;
            if (hit.label === "broken") counts.broken++;
            else if (hit.label === "rate-limited") counts.rateLimited++;
            else counts.unverified++;
          }
          var first = document.querySelector("a[data-blg-highlighted]");
          if (first && typeof first.scrollIntoView === "function") {
            try { first.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) { first.scrollIntoView(); }
          }
          counts.targets = items.length;
          return counts;
        },
        args: [targets]
      });
      const c = (inj && inj[0] && inj[0].result) ? inj[0].result : null;
      if (!c) { setStatus("Could not highlight links on this page."); return; }
      if (c.anchors === 0) {
        setStatus("No matching links found on the page (it may have changed since the check).");
      } else {
        setStatus("Highlighted " + c.broken + " broken (red), " + c.rateLimited + " rate-limited (purple), and " + c.unverified + " unverified (amber) link(s) on the page.");
      }
    } catch (err) {
      setStatus("Cannot highlight on this page. Try a regular http/https page.");
    }
  });

  document.getElementById("clear-btn").addEventListener("click", async function() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) { setStatus("No active tab found."); return; }
      const inj = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function clearHighlights() {
          var removed = 0;
          var badges = document.querySelectorAll("[data-blg-badge]");
          for (var i = 0; i < badges.length; i++) { badges[i].parentNode.removeChild(badges[i]); }
          var anchors = document.querySelectorAll("a[data-blg-highlighted]");
          for (var j = 0; j < anchors.length; j++) {
            var a = anchors[j];
            a.style.outline = a.dataset.blgPrevOutline || "";
            a.style.outlineOffset = a.dataset.blgPrevOutlineOffset || "";
            a.style.backgroundColor = a.dataset.blgPrevBg || "";
            delete a.dataset.blgHighlighted;
            delete a.dataset.blgPrevOutline;
            delete a.dataset.blgPrevOutlineOffset;
            delete a.dataset.blgPrevBg;
            removed++;
          }
          return removed;
        },
        args: []
      });
      const n = (inj && inj[0] && typeof inj[0].result === "number") ? inj[0].result : 0;
      setStatus(n > 0 ? ("Cleared " + n + " highlight(s).") : "No highlights to clear.");
    } catch (err) {
      setStatus("Cannot clear highlights on this page.");
    }
  });

  document.getElementById("export-btn").addEventListener("click", function() {
    if (!scanResults) return;
    const rows = [["url", "status", "result"]];
    for (const item of scanResults.items) {
      function csvSafe(val) {
        var s = String(val);
        if (s.length > 0 && "=+-@\t\r".indexOf(s[0]) !== -1) { s = "'" + s; }
        return '"' + s.replace(/"/g, '""') + '"';
      }
      // For rate-limited items, use the descriptive label in export
      const exportLabel = item.label === "rate-limited" ? "Rate-limited / bot-protected" : item.label;
      rows.push([csvSafe(item.url), csvSafe(item.status), csvSafe(exportLabel)]);
    }
    const csv = rows.map(function(r) { return r.join(","); }).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "broken-links.csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });
});

/* Conversion standard config (BLG 1.0.3). Helios approved default: NO domain prefill,
 * because the published BLG extension privacy statement says no page URL or origin is included.
 * The prefilled variant stays behind this single constant, default OFF. */
var BLG_CTA_PREFILL_DOMAIN = false;
var TESSARA_REVIEW_ENABLED = true;
var TESSARA_REVIEW_URL = "https://chromewebstore.google.com/detail/ooeghaocehmbjnnilgbafjiappjkdmlf/reviews";
function tessaraCtaHref(scannedUrl) {
  if (BLG_CTA_PREFILL_DOMAIN && scannedUrl) {
    try {
      var host = new URL(scannedUrl).host;
      if (host) return "https://brokenlinkguard.com/?domain=" + encodeURIComponent(host) + "&ref=chrome-ext#pricing";
    } catch (e) {}
  }
  return "https://brokenlinkguard.com/?ref=chrome-ext#pricing";
}

/* ---- Tessara Extension Distribution & Conversion Standard (Items 2 and 3), BLG 1.0.3 ----
 * Item 2: one subtle monitoring CTA line under the results, shown only after a successful scan.
 * Item 3: polite store-review prompt on/after successful scan #3 (chrome.storage.local counters).
 * Pure DOM (createElement / textContent), no innerHTML, no inline styles, no inline handlers.
 * Storage errors never block or change the scan result.
 */
var TESSARA_CONV = {
  CTA_TEXT: "Want this checked automatically every day with email alerts? ",
  CTA_LINK_TEXT: "Monitor this site \u2192",
  REVIEW_TEXT: "Enjoying this? Leave a quick review",
  REVIEW_DISMISS_LABEL: "Dismiss review prompt",
  REVIEW_AFTER_SCANS: 3,
  KEY_SCANS: "tessara_success_scans",
  KEY_DISMISSED: "tessara_review_dismissed",
  KEY_CLICKED: "tessara_review_clicked",
  reviewShownThisOpen: false, // at most once per popup open
  lastScannedUrl: ""
};

function tessaraStorageGet(keys) {
  return new Promise(function (resolve) {
    try {
      if (!chrome.storage || !chrome.storage.local) { resolve({}); return; }
      chrome.storage.local.get(keys, function (items) {
        if (chrome.runtime && chrome.runtime.lastError) { resolve({}); return; }
        resolve(items || {});
      });
    } catch (e) { resolve({}); }
  });
}

function tessaraStorageSet(obj) {
  return new Promise(function (resolve) {
    try {
      if (!chrome.storage || !chrome.storage.local) { resolve(false); return; }
      chrome.storage.local.set(obj, function () {
        resolve(!(chrome.runtime && chrome.runtime.lastError));
      });
    } catch (e) { resolve(false); }
  });
}

function tessaraClear(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

function tessaraHideConversionUi() {
  var cta = document.getElementById("tessara-cta");
  var rev = document.getElementById("tessara-review");
  if (cta) { tessaraClear(cta); cta.hidden = true; }
  if (rev) { tessaraClear(rev); rev.hidden = true; }
}

function tessaraShowCta(href) {
  var cta = document.getElementById("tessara-cta");
  if (!cta) return;
  tessaraClear(cta);
  cta.appendChild(document.createTextNode(TESSARA_CONV.CTA_TEXT));
  var a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  a.className = "tessara-cta-link";
  a.textContent = TESSARA_CONV.CTA_LINK_TEXT;
  cta.appendChild(a);
  cta.hidden = false;
}

function tessaraHideReview() {
  var rev = document.getElementById("tessara-review");
  if (rev) { tessaraClear(rev); rev.hidden = true; }
}

function tessaraShowReview() {
  var rev = document.getElementById("tessara-review");
  if (!rev) return;
  tessaraClear(rev);
  var a = document.createElement("a");
  a.href = TESSARA_REVIEW_URL;
  a.target = "_blank";
  a.rel = "noopener";
  a.className = "tessara-review-link";
  a.textContent = TESSARA_CONV.REVIEW_TEXT;
  a.addEventListener("click", function () {
    var o = {}; o[TESSARA_CONV.KEY_CLICKED] = true;
    tessaraStorageSet(o);
    tessaraHideReview();
  });
  var x = document.createElement("button");
  x.type = "button";
  x.className = "tessara-review-dismiss";
  x.setAttribute("aria-label", TESSARA_CONV.REVIEW_DISMISS_LABEL);
  x.setAttribute("title", TESSARA_CONV.REVIEW_DISMISS_LABEL);
  x.textContent = "x";
  x.addEventListener("click", function () {
    var o = {}; o[TESSARA_CONV.KEY_DISMISSED] = true;
    tessaraStorageSet(o);
    tessaraHideReview();
  });
  rev.appendChild(a);
  rev.appendChild(x);
  rev.hidden = false;
  TESSARA_CONV.reviewShownThisOpen = true;
}

/* Called only after a successful scan whose results are rendered. Never throws. */
async function tessaraOnScanSuccess(scannedUrl) {
  try {
    TESSARA_CONV.lastScannedUrl = typeof scannedUrl === "string" ? scannedUrl : "";
    tessaraShowCta(tessaraCtaHref(TESSARA_CONV.lastScannedUrl));
    var data = await tessaraStorageGet([TESSARA_CONV.KEY_SCANS, TESSARA_CONV.KEY_DISMISSED, TESSARA_CONV.KEY_CLICKED]);
    var n = parseInt(data[TESSARA_CONV.KEY_SCANS], 10);
    if (!isFinite(n) || n < 0) n = 0;
    n += 1;
    var upd = {}; upd[TESSARA_CONV.KEY_SCANS] = n;
    await tessaraStorageSet(upd);
    if (!TESSARA_REVIEW_ENABLED || !TESSARA_REVIEW_URL) return;
    if (n < TESSARA_CONV.REVIEW_AFTER_SCANS) return;
    if (data[TESSARA_CONV.KEY_DISMISSED] === true || data[TESSARA_CONV.KEY_CLICKED] === true) return;
    if (TESSARA_CONV.reviewShownThisOpen) return;
    tessaraShowReview();
  } catch (e) { /* conversion UI must never break the scan */ }
}
