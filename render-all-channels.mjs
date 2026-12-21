// render-all-channels.mjs — dynamic, every-channel HLS rendering.
//
// Fetches channel records live from Firebase RTDB (channels.json) and, for
// each channel, expands its published schedule into a renderer manifest:
// manual schedule slots (incl. folder playlists + split ranges) win in
// chronological order, gaps fall back to the bumper asset (looped when it is
// a direct file) or a slate, screenbugs/clock/ticker settings are mapped to
// burned overlays. Each channel is rendered through render-channel-hls.mjs
// into <outRoot>/<channelId>/<stamp>/ and a summary JSON is written for the
// publish/patch steps.
//
//   node render-all-channels.mjs --firebase https://<db>.firebasedatabase.app \
//     --out publish --hours 1 --max-height 480 --lead-hours 20 \
//     [--summary summary.json] [--only id1,id2] [--font PATH]
//
// Scope notes: manual slots and automated (day-template) schedules are both
// expanded for the window and merged with manual taking priority where they
// overlap (mirroring the watch engine, which only falls back to automated
// sessions when no manual slot covers the time). Automated expansion ports
// the watch engine's buildAutoDayTimeline semantics: channel-timezone day
// matching (weekday/month/year/date filters), fixed start anchors, dynamic
// sequencing, flood/fill-to-next-anchor folder entries, seeded folder
// re-expansion per day, filler presets (pre/post roll, per-video for folder
// entries in "every" mode, schedule-level gap fill) and tail repeat/filler
// looping — all clamped to the channel-tz calendar day. YouTube/Vimeo slots
// (manual or automated) become timed slates so the burned timeline stays
// aligned with the guide. Per-channel notes are printed and included in the
// summary (manualClips / autoClips / burnableClips / unburnableClips / gaps).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------- pure helpers (no fs/process — unit-testable) ----------

export function fbList(v) {
  if (Array.isArray(v)) return v.filter((x) => x != null);
  if (v && typeof v === "object") {
    return Object.keys(v).sort((a, b) => (isNaN(Number(a)) || isNaN(Number(b)) ? String(a).localeCompare(String(b)) : Number(a) - Number(b)))
      .map((k) => v[k]).filter((x) => x != null);
  }
  return [];
}
export function hmsToSeconds(hms) {
  if (hms == null) return 0;
  const p = String(hms).trim().split(":");
  if (p.length === 0) return 0;
  const sec = parseFloat(p.pop());
  if (!isFinite(sec) || sec < 0) return 0;
  const min = p.length ? parseFloat(p.pop()) || 0 : 0;
  const hr = p.length ? parseFloat(p.pop()) || 0 : 0;
  return hr * 3600 + min * 60 + sec;
}
export function gdFileId(input) {
  const raw = String(input || "").trim();
  let m = raw.match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})/i);
  if (m) return m[1];
  m = raw.match(/docs\.google\.com\/file\/d\/([A-Za-z0-9_-]{10,})/i);
  if (m) return m[1];
  m = raw.match(/drive\.google\.com\/(?:open|uc|thumbnail)\?[^#]*\bid=([A-Za-z0-9_-]{10,})/i);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{25,}$/.test(raw) ? raw : null;
}
export function gdDirectUrl(input) {
  return "https://drive.google.com/uc?export=download&id=" + encodeURIComponent(gdFileId(input) || String(input || ""));
}
export function slugSafe(s) {
  return String(s || "channel").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "channel";
}
export function tileStartAt(nowMs, tileHours, leadMs) {
  const tileMs = Math.max(3600000, Math.round(Number(tileHours) || 0) * 3600000);
  return Math.ceil((nowMs + (leadMs || 0)) / tileMs) * tileMs;
}
function bugWindow(bug, total) {
  const mode = bug.showMode || "always";
  let from = 0, to = total;
  if (mode === "at-end") { from = Math.max(0, total - (bug.showBeforeEnd != null ? Number(bug.showBeforeEnd) : 10)); }
  else if (mode === "at-start" || mode === "timed") { from = Math.max(0, Number(bug.showDelay) || 0); }
  if ((mode === "timed" || mode === "at-end") && Number(bug.showDuration) > 0) to = Math.min(total, from + Number(bug.showDuration));
  return { from, to: Math.max(from, to) };
}
function bugXY(bug, wPct, aspect) {
  const insetX = 2, insetY = 2 * (aspect || 16 / 9);
  const offX = Number(bug.offsetX) || 0, offY = Number(bug.offsetY) || 0;
  const pos = String(bug.position || "top-right");
  if (pos === "fit-player") return { x: 0, y: 0, w: 100 };
  const w = Math.min(100, Math.max(1, Number(bug.sizeInput) || 8));
  let x = pos.includes("left") ? insetX + offX : 100 - w - Math.max(0, insetX - offX);
  let y = pos.includes("top") ? insetY + offY : 94 - offY;
  if (pos.includes("center")) x = (100 - w) / 2;
  return { x: Math.round(Math.min(99, Math.max(0, x)) * 10) / 10, y: Math.round(Math.min(99, Math.max(0, y)) * 10) / 10, w };
}
function allFolderVideos(library, folderId) {
  const out = [];
  const walk = (fid) => {
    for (const v of library) {
      if ((v.parentId || null) !== (fid || null)) continue;
      if (v.type === "folder") walk(v.id);
      else out.push(v);
    }
  };
  walk(folderId);
  return out;
}
function directSrc(platform, src) {
  if (!src) return null;
  if (platform === "direct") return String(src);
  if (platform === "gdrive") return gdDirectUrl(src);
  return null;
}

// ---------- automated-schedule helpers (ported from src/watch.html) ----------

export function hashSeedString(str) {
  let h = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function seededShuffle(arr, seed) {
  const a = [...arr];
  const rnd = mulberry32(seed >>> 0);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); const tmp = a[i]; a[i] = a[j]; a[j] = tmp; }
  return a;
}
export function secondsToHMS(secs) {
  if (!isFinite(secs) || secs < 0) secs = 0;
  const totalMs = Math.round(secs * 1000);
  const h = Math.floor(totalMs / 3600000), m = Math.floor((totalMs % 3600000) / 60000), s = Math.floor((totalMs % 60000) / 1000), ms = totalMs % 1000;
  const base = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  if (ms === 0) return base;
  return base + "." + String(ms).padStart(3, "0").replace(/0+$/, "");
}
export function validTimezoneName(tz) {
  try { new Intl.DateTimeFormat("en-GB", { timeZone: tz }); return tz; } catch (e) { return "UTC"; }
}
export function formatDateInZoneMs(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
    const obj = {};
    parts.forEach((p) => { if (p.type !== "literal") obj[p.type] = p.value; });
    if (!obj.year || !obj.month || !obj.day) throw new Error("bad date parts");
    return `${obj.year}-${obj.month}-${obj.day}`;
  } catch (e) {
    return new Date(ms).toISOString().slice(0, 10);
  }
}
export function zonedWallClockToUtcMs(wallClockStr, timeZone) {
  if (!wallClockStr) return null;
  const match = String(wallClockStr).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;
  const Y = parseInt(match[1], 10), MO = parseInt(match[2], 10) - 1, D = parseInt(match[3], 10), H = parseInt(match[4], 10), MI = parseInt(match[5], 10), SE = match[6] ? parseInt(match[6], 10) : 0;
  const tz = validTimezoneName(timeZone);
  try {
    let utcGuess = Date.UTC(Y, MO, D, H, MI, SE);
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    for (let i = 0; i < 3; i++) {
      const parts = fmt.formatToParts(new Date(utcGuess));
      const obj = {};
      parts.forEach((p) => { if (p.type !== "literal") obj[p.type] = p.value; });
      const producedH = obj.hour === "24" ? "00" : obj.hour;
      const producedMs = Date.UTC(parseInt(obj.year, 10), parseInt(obj.month, 10) - 1, parseInt(obj.day, 10), parseInt(producedH, 10), parseInt(obj.minute, 10), parseInt(obj.second, 10));
      const wantedMs = Date.UTC(Y, MO, D, H, MI, SE);
      const diff = wantedMs - producedMs;
      if (diff === 0) break;
      utcGuess += diff;
    }
    return utcGuess;
  } catch (e) { return null; }
}
function zonedMinuteSecond(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, minute: "2-digit", second: "2-digit", hour: "2-digit", hour12: false }).formatToParts(new Date(ms));
    const o = {};
    parts.forEach((p) => { if (p.type !== "literal") o[p.type] = p.value; });
    return { minute: parseInt(o.minute, 10) || 0, second: parseInt(o.second, 10) || 0 };
  } catch (e) {
    const d = new Date(ms);
    return { minute: d.getMinutes(), second: d.getSeconds() };
  }
}
export function addDaysToDayStr(dayStr, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr || ""));
  if (!m) return dayStr;
  const ms = Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10), 12, 0, 0) + n * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}
export function autoScheduleMatchesDay(a, dayStr) {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr || ""));
  if (!dm) return false;
  const year = parseInt(dm[1], 10), month = parseInt(dm[2], 10) - 1, day = parseInt(dm[3], 10);
  if (!isFinite(year) || !isFinite(month) || !isFinite(day)) return false;
  const dow = new Date(Date.UTC(year, month, day, 12, 0, 0)).getUTCDay();
  const years = fbList(a && a.years).map(Number).filter(isFinite);
  const months = fbList(a && a.months).map(Number).filter(isFinite);
  const days = fbList(a && a.days).map(Number).filter(isFinite);
  const dates = fbList(a && a.dates).map((d) => String(d));
  if (years.length && !years.includes(year)) return false;
  if (months.length && !months.includes(month)) return false;
  if (days.length && !days.includes(dow)) return false;
  if (dates.length && !dates.includes(dayStr)) return false;
  return true;
}
export function migrateAutoScheduleLocal(aIn) {
  if (!aIn || typeof aIn !== "object") return aIn;
  const a = { ...aIn, items: fbList(aIn.items).map((it) => (it && typeof it === "object" ? { ...it } : it)) };
  try {
    const seen = new Set();
    const out = [];
    for (const raw0 of fbList(a.dates)) {
      const raw = String(raw0 || "").trim();
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
      if (!m) continue;
      const Y = parseInt(m[1], 10), M = parseInt(m[2], 10), D = parseInt(m[3], 10);
      if (!(M >= 1 && M <= 12 && D >= 1 && D <= 31)) continue;
      const chk = new Date(Date.UTC(Y, M - 1, D));
      if (chk.getUTCFullYear() !== Y || chk.getUTCMonth() !== M - 1 || chk.getUTCDate() !== D) continue;
      if (!seen.has(raw)) { seen.add(raw); out.push(raw); }
    }
    out.sort();
    a.dates = out;
  } catch (e) { a.dates = []; }
  if (!a._etzv2) {
    const hasStart = a.items.some((it) => it && it.startType);
    if (!hasStart) {
      if (a.trigger === "time" && a.time) {
        a.items.forEach((it, i) => { it.startType = i === 0 ? "fixed" : "dynamic"; if (i === 0) it.startTime = a.time || "08:00"; });
      } else {
        a.items.forEach((it) => { it.startType = "dynamic"; });
      }
    }
  }
  a.items.forEach((it) => {
    if (!it || typeof it !== "object") return;
    it.fillerIds = fbList(it.fillerIds).map(Number).filter(isFinite);
    if (it.fillerMode !== "every") it.fillerMode = "once";
    it.screenbugIds = fbList(it.screenbugIds).map(Number).filter(isFinite);
    if (it.hideGlobalBugs !== true) it.hideGlobalBugs = false;
    if (!it.startType) it.startType = "dynamic";
    if (it.startType === "fixed" && !it.startTime) it.startTime = a.time || "08:00";
    if (it.order === "random") it.order = "shuffle";
    if (it.order !== "chronological") it.order = "shuffle";
    if (it.kind !== "video" && it.kind !== "folder") it.kind = "video";
    if (!it.playMode) it.playMode = "count";
    if (!it.guideMode) it.guideMode = "normal";
  });
  if (a.tailMode !== "filler" && a.tailMode !== "repeat") a.tailMode = (a.trigger === "after") ? "repeat" : "offair";
  return a;
}
export function allFolderVideosWatch(library, folderId) {
  const videos = [];
  function walk(fid) {
    const children = library.filter((v) => v && (v.parentId || null) === (fid || null));
    const folders = children.filter((v) => v.type === "folder").sort((a, b) => (a.title || "").localeCompare(b.title || ""));
    const vids = children.filter((v) => v.type !== "folder");
    folders.forEach((f) => walk(f.id));
    vids.forEach((v) => videos.push(v));
  }
  walk(folderId);
  return videos;
}
export function expandFolderToPlaylistAuto(folder, playMode, playCount, playDuration, order, startVideoId, seed, library) {
  let pool = allFolderVideosWatch(library, folder.id);
  if (pool.length === 0) return [];
  if (order === "chronological" && startVideoId) {
    const idx = pool.findIndex((v) => Number(v.id) === Number(startVideoId));
    if (idx > 0) pool = [...pool.slice(idx), ...pool.slice(0, idx)];
  }
  if (order === "random" || order === "shuffle") pool = seededShuffle(pool, (typeof seed === "number" && isFinite(seed) ? seed : hashSeedString(String(folder.id))));
  const result = [];
  if (playMode === "count") {
    const n = Math.max(1, parseInt(playCount, 10) || 1);
    for (let i = 0; i < n; i++) result.push({ ...pool[i % pool.length] });
  } else if (playMode === "duration") {
    const target = hmsToSeconds(playDuration) || 1800;
    let acc = 0, i = 0;
    while (acc < target && i < pool.length) {
      const v = pool[i];
      const d = hmsToSeconds(v.durationString);
      if (d <= 0) { i++; continue; }
      result.push({ ...v }); acc += d; i++;
    }
  } else if (playMode === "flood") {
    const target = hmsToSeconds(playDuration) || 1800;
    let acc = 0, i = 0;
    while (acc < target && i < 500) {
      const v = pool[i % pool.length];
      const d = hmsToSeconds(v.durationString);
      const rem = target - acc;
      if (d <= 0) { i++; continue; }
      if (d > rem) {
        const nc = { ...v, durationString: secondsToHMS(rem) };
        if (nc.srcStart != null && nc.srcEnd != null && isFinite(nc.srcStart)) nc.srcEnd = nc.srcStart + rem;
        result.push(nc); acc = target; break;
      }
      result.push({ ...v }); acc += d; i++;
    }
  }
  return result;
}
export function trimClipsToSecsAuto(clips, maxSecs) {
  if (!Array.isArray(clips)) return [];
  if (!(maxSecs > 0)) return [];
  const out = [];
  let acc = 0;
  for (const c of clips) {
    if (!c || typeof c !== "object") continue;
    const d = hmsToSeconds(c.durationString);
    if (!(d > 0)) continue;
    const rem = maxSecs - acc;
    if (!(rem > 0)) break;
    if (d <= rem) { out.push(c); acc += d; }
    else {
      const nc = { ...c, durationString: secondsToHMS(rem) };
      if (nc.srcStart != null && nc.srcEnd != null && isFinite(nc.srcStart)) nc.srcEnd = nc.srcStart + rem;
      out.push(nc); acc += rem; break;
    }
  }
  return out;
}

// ---- source health preflight (prep/list-only): find dead links up front ----
// ErsatzTV/Tunarr health-check their ffmpeg sessions; the serverless
// equivalent is checking every distinct source URL once in prep and
// reporting dead ones (404/410/timeout) per channel, so they can be fixed
// in Studio instead of discovered as mid-leg ffmpeg failures. Range fetch:
// only response headers are read, the body is aborted immediately.
export async function probeSourceUrl(url, timeoutMs = 8000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" }, signal: c.signal, redirect: "follow" });
    clearTimeout(t);
    try { c.abort(); } catch { /* body intentionally not consumed */ }
    return { url, ok: r.status < 400, status: r.status };
  } catch (e) {
    clearTimeout(t);
    return { url, ok: false, status: 0, error: (e && e.name === "AbortError") ? "timeout after " + timeoutMs + "ms" : String((e && e.message) || e) };
  }
}
export async function checkManifestSources(manifest, cache = new Map(), concurrency = 6, timeoutMs = 8000) {
  const wanted = new Map(); // url -> [segment titles]
  for (const s of (manifest && manifest.segments) || []) {
    if (!s || !s.src || !/^https?:\/\//i.test(String(s.src))) continue;
    const u = String(s.src);
    if (!wanted.has(u)) wanted.set(u, []);
    wanted.get(u).push(s.title || s.src);
  }
  const urls = [...wanted.keys()];
  const results = new Map();
  let idx = 0;
  const worker = async () => {
    while (idx < urls.length) {
      const u = urls[idx++];
      if (cache.has(u)) results.set(u, cache.get(u));
      else { const r = await probeSourceUrl(u, timeoutMs); cache.set(u, r); results.set(u, r); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length || 1) }, worker));
  const dead = [];
  for (const [u, titles] of wanted) {
    const r = results.get(u);
    if (r && !r.ok) dead.push({ url: u, status: r.status, error: r.error || "", segments: titles.slice(0, 3) });
  }
  return { checked: urls.length, dead };
}

export function buildChannelManifest(rec, opts) {
  const o = opts || {};
  const startAt = Number(o.startAt) || 0;
  const windowEnd = startAt + (Number(o.durationSec) || 3600) * 1000;
  const maxHeight = Math.max(144, Number(o.maxHeight) || 720);
  const aspectW = parseFloat(rec.channelAspectW) || 16;
  const aspectH = parseFloat(rec.channelAspectH) || 9;
  const aspect = aspectW / aspectH;
  const H = Math.max(72, Math.min(maxHeight, Math.round(Number(rec.channelQualityH) || 1080)));
  const W = Math.max(160, Math.round(H * aspect / 2) * 2);
  const library = fbList(rec.library);
  const libById = new Map();
  for (const v of library) if (v && v.id != null) libById.set(Number(v.id), v);
  const fillerPresets = fbList(rec.fillerPresets).filter((p) => p && typeof p === "object");
  const tz = validTimezoneName(rec.channelTimezone || "UTC");
  const bugs = fbList(rec.screenbugs).filter((b) => b && typeof b === "object" && b.imageUrl);
  const globalBugs = bugs.filter((b) => !b.scope || b.scope === "global");
  const notes = { manualClips: 0, autoClips: 0, burnableClips: 0, unburnableClips: 0, autoSchedules: fbList(rec.autoSchedules).length, gaps: 0 };

  function bugsFor(item, total) {
    const picked = [];
    const seen = new Set();
    const push = (b) => { if (b && !seen.has(b.id)) { seen.add(b.id); picked.push(b); } };
    if (!item || item.hideGlobalBugs !== true) globalBugs.forEach(push);
    const ids = (item && Array.isArray(item.screenbugIds)) ? item.screenbugIds.map(Number) : [];
    for (const b of bugs) if (ids.includes(Number(b.id))) push(b);
    return picked.map((b) => {
      const win = bugWindow(b, total);
      const pos = bugXY(b, Number(b.sizeInput) || 8, aspect);
      return { src: String(b.imageUrl), x: pos.x, y: pos.y, w: pos.w, opacity: b.opacity == null ? 100 : Number(b.opacity), from: win.from, to: win.to >= total ? null : win.to };
    });
  }

  function findPadFb(exclude) {
    const isB = (v) => String(v.title || "").toLowerCase().includes("bumper") || String(v.title || "").toLowerCase().includes("fallback");
    for (const v of library) {
      if (!v || v.type === "folder") continue;
      if (!isB(v)) continue;
      if (exclude && exclude.has(Number(v.id))) continue;
      if (hmsToSeconds(v.durationString) > 0) return v;
    }
    for (const v of library) {
      if (!v || v.type === "folder") continue;
      if (!isB(v)) continue;
      return v;
    }
    return null;
  }
  function expandFillerToDurationAuto(preset, targetSecs, seedNum) {
    const pool = fbList(preset && preset.videoIds).map((id) => libById.get(Number(id))).filter((v) => v && v.type !== "folder");
    if (!pool.length || !(targetSecs > 0)) return [];
    const allowDup = preset.allowDuplicates !== false;
    const padBehavior = preset.padBehavior || "pad";
    const ordered = seededShuffle(pool, (seedNum == null ? 1 : seedNum) >>> 0);
    const out = [];
    let acc = 0;
    if (padBehavior === "fill") {
      if (allowDup) {
        let idx = 0, guard = 0;
        while (acc < targetSecs && guard < 500) {
          guard++;
          const v = ordered[idx % ordered.length]; idx++;
          const d = hmsToSeconds(v.durationString);
          if (!(d > 0)) continue;
          const rem = targetSecs - acc;
          if (d > rem) {
            if (out.length === 0) { out.push({ ...v }); acc += d; }
            else {
              let anyFits = false;
              for (const cand of ordered) { const cd = hmsToSeconds(cand.durationString); if (cd > 0 && cd <= rem) { anyFits = true; break; } }
              if (!anyFits) break;
            }
            continue;
          }
          out.push({ ...v }); acc += d;
        }
      } else {
        for (let k = 0; k < ordered.length && acc < targetSecs; k++) {
          const v = ordered[k];
          const d = hmsToSeconds(v.durationString);
          if (!(d > 0)) continue;
          if (d <= (targetSecs - acc)) { out.push({ ...v }); acc += d; }
        }
        if (out.length === 0 && ordered.length) {
          let shortest = ordered[0], sd = hmsToSeconds(ordered[0].durationString) || Infinity;
          for (const cand of ordered) { const cd = hmsToSeconds(cand.durationString); if (cd > 0 && cd < sd) { sd = cd; shortest = cand; } }
          if (shortest) out.push({ ...shortest });
        }
      }
      return out;
    }
    if (allowDup) {
      let i = 0, guard = 0;
      while (acc < targetSecs && guard < 500) {
        guard++;
        const v = ordered[i % ordered.length]; i++;
        const d = hmsToSeconds(v.durationString);
        if (!(d > 0)) continue;
        const rem = targetSecs - acc;
        if (d > rem) {
          let anyFits = false;
          for (const cand of ordered) { const cd = hmsToSeconds(cand.durationString); if (cd > 0 && cd <= rem) { anyFits = true; break; } }
          if (!anyFits) break;
          continue;
        }
        out.push({ ...v }); acc += d;
      }
    } else {
      for (let k = 0; k < ordered.length && acc < targetSecs; k++) {
        const v = ordered[k];
        const d = hmsToSeconds(v.durationString);
        if (!(d > 0)) continue;
        if (d <= (targetSecs - acc)) { out.push({ ...v }); acc += d; }
      }
    }
    if (acc < targetSecs) {
      const rem = targetSecs - acc;
      if (rem > 0) {
        const fb = findPadFb(allowDup ? null : new Set(out.map((c) => Number(c.id))));
        if (fb) out.push({ ...fb, durationString: secondsToHMS(rem) });
      }
    }
    return out;
  }
  function expandAutoFillerPresetAuto(preset, anchorMs, seedNum) {
    if (!preset || !Array.isArray(preset.videoIds) || !preset.videoIds.length) return [];
    const pool = preset.videoIds.map((id) => libById.get(Number(id))).filter((v) => v && v.type !== "folder");
    if (!pool.length) return [];
    const allowDup = preset.allowDuplicates !== false;
    const padBehavior = preset.padBehavior || "pad";
    const pBugs = fbList(preset.screenbugIds).map(Number).filter(isFinite);
    const pHide = preset.hideGlobalBugs === true;
    const tag = (c) => { c.screenbugIds = pBugs.slice(); c.hideGlobalBugs = pHide; return c; };
    const ordered = seededShuffle(pool, (seedNum == null ? 1 : seedNum) >>> 0);
    const mode = preset.durationMode || "fixed";
    if (mode === "count") {
      const n = Math.max(1, parseInt(preset.countVal, 10) || 1);
      const out = [];
      const limit = allowDup ? n : Math.min(n, ordered.length);
      for (let i = 0; i < limit; i++) {
        const v = allowDup ? ordered[i % ordered.length] : ordered[i];
        out.push(tag({ ...v, title: "[FILLER] " + (v.title || "Filler") }));
      }
      return out;
    }
    let target = 0;
    if (mode === "fixed") {
      target = hmsToSeconds(preset.fixedVal || "02:00");
    } else if (mode === "pad") {
      const iv = (parseInt(preset.padVal, 10) || 5) * 60;
      if (!(iv > 0)) return [];
      const { minute, second } = zonedMinuteSecond(anchorMs, tz);
      const tsph = minute * 60 + second;
      const r = tsph % iv;
      target = r > 0 ? iv - r : iv;
    }
    if (!(target > 0)) return [];
    const mkClip = (v, ds) => tag({ ...v, title: "[FILLER] " + (v.title || "Filler"), durationString: ds || v.durationString });
    const out = [];
    let acc = 0;
    if (padBehavior === "fill") {
      if (allowDup) {
        let idx = 0, guard = 0;
        while (acc < target && guard < 500) {
          guard++;
          const v = ordered[idx % ordered.length]; idx++;
          const d = hmsToSeconds(v.durationString);
          if (!(d > 0)) continue;
          const rem = target - acc;
          if (d > rem) {
            if (out.length === 0) { out.push(mkClip(v)); acc += d; }
            else {
              let anyFits = false;
              for (const cand of ordered) { const cd = hmsToSeconds(cand.durationString); if (cd > 0 && cd <= rem) { anyFits = true; break; } }
              if (!anyFits) break;
            }
            continue;
          }
          out.push(mkClip(v)); acc += d;
        }
      } else {
        for (let k = 0; k < ordered.length && acc < target; k++) {
          const v = ordered[k];
          const d = hmsToSeconds(v.durationString);
          if (!(d > 0)) continue;
          const rem = target - acc;
          if (d <= rem) { out.push(mkClip(v)); acc += d; }
        }
        if (out.length === 0) {
          let shortest = ordered[0], sd = hmsToSeconds(ordered[0].durationString) || Infinity;
          for (const cand of ordered) { const cd = hmsToSeconds(cand.durationString); if (cd > 0 && cd < sd) { sd = cd; shortest = cand; } }
          if (shortest) out.push(mkClip(shortest));
        }
      }
      return out;
    }
    if (allowDup) {
      let i = 0, guard = 0;
      while (acc < target && guard < 500) {
        guard++;
        const v = ordered[i % ordered.length]; i++;
        const d = hmsToSeconds(v.durationString);
        if (!(d > 0)) continue;
        const rem = target - acc;
        if (d > rem) {
          let anyFits = false;
          for (const cand of ordered) { const cd = hmsToSeconds(cand.durationString); if (cd > 0 && cd <= rem) { anyFits = true; break; } }
          if (!anyFits) break;
          continue;
        }
        out.push(tag({ ...v, title: "[FILLER] " + (v.title || "Filler") })); acc += d;
      }
    } else {
      for (let k = 0; k < ordered.length && acc < target; k++) {
        const v = ordered[k];
        const d = hmsToSeconds(v.durationString);
        if (!(d > 0)) continue;
        const rem = target - acc;
        if (d <= rem) { out.push(tag({ ...v, title: "[FILLER] " + (v.title || "Filler") })); acc += d; }
      }
    }
    if (acc < target) {
      const rem = target - acc;
      if (rem > 0) {
        const fb = findPadFb(allowDup ? null : new Set(out.map((c) => Number(c.id))));
        if (fb) out.push(tag({ ...fb, title: "[FILLER] " + (fb.title || "Filler"), durationString: secondsToHMS(rem) }));
      }
    }
    return out;
  }
  function aggregateFillerBugsAuto(clips) {
    const ids = [];
    let hide = true, any = false;
    for (const c of clips || []) {
      if (!c) continue;
      any = true;
      if (c.hideGlobalBugs !== true) hide = false;
      for (const id0 of (Array.isArray(c.screenbugIds) ? c.screenbugIds : [])) {
        const id = Number(id0);
        if (isFinite(id) && !ids.includes(id)) ids.push(id);
      }
    }
    return { screenbugIds: ids, hideGlobalBugs: any && hide };
  }
  function autoItemFillerClipsAuto(a, entryIdx, dayStr, anchorMs, which, videoIdx) {
    const entries = fbList(a.items);
    const e = entries[entryIdx];
    if (!e) return [];
    const ids = fbList(e.fillerIds);
    if (!ids.length) return [];
    const out = [];
    let anchor = anchorMs;
    for (const pid of ids) {
      const preset = fillerPresets.find((p) => Number(p.id) === Number(pid));
      if (!preset || !Array.isArray(preset.videoIds) || !preset.videoIds.length) continue;
      const isPost = (preset.type || "pre-roll") === "post-roll";
      if ((which === "post") !== isPost) continue;
      const seed = hashSeedString(String(a.id) + ":" + String(dayStr) + ":" + entryIdx + ":" + which + ":" + String(preset.id) + (videoIdx != null ? ":v" + videoIdx : ""));
      const clips = expandAutoFillerPresetAuto(preset, anchor, seed);
      for (const c of clips) { out.push(c); anchor += hmsToSeconds(c.durationString) * 1000; }
    }
    return out;
  }
  function autoEntryContentAuto(a, entryIdx, dayStr, fillTargetSecs) {
    const entries = fbList(a.items);
    const e = entries[entryIdx];
    if (!e) return null;
    const lib = libById.get(Number(e.libId));
    if (!lib) return null;
    const seed = hashSeedString(String(a.id) + ":" + String(dayStr) + ":" + entryIdx);
    if (e.kind !== "folder") {
      let vDur = hmsToSeconds(lib.durationString);
      if (lib.srcStart != null && lib.srcEnd != null && isFinite(lib.srcStart) && lib.srcEnd > lib.srcStart) vDur = lib.srcEnd - lib.srcStart;
      return { kind: "video", libId: lib.id, title: lib.title, durSecs: vDur, playlist: null, guide: e.guideMode || "normal", id: lib.id, platform: lib.platform, src: lib.src, srcStart: lib.srcStart, srcEnd: lib.srcEnd };
    }
    let mode = e.playMode || "count", dur = e.playDuration || "30:00";
    if (mode === "fill") { mode = "flood"; dur = secondsToHMS(Math.max(60, fillTargetSecs || hmsToSeconds(e.playDuration || "30:00") || 1800)); }
    const pl = expandFolderToPlaylistAuto(lib, mode, e.playCount || 1, dur, e.order === "chronological" ? "chronological" : "random", e.startVideoId, seed, library);
    if (!pl.length) return null;
    return { kind: "folder", libId: lib.id, title: lib.title, durSecs: pl.reduce((s, i) => s + hmsToSeconds(i.durationString), 0), playlist: pl, guide: e.guideMode || "normal" };
  }
  function buildAutoDayTimelineAuto(a, dayStr) {
    const dayStartMs = zonedWallClockToUtcMs(dayStr + "T00:00", tz);
    if (dayStartMs == null) return null;
    const dayEndMs = dayStartMs + 86400000;
    const entries = fbList(a.items);
    const anchors = [];
    entries.forEach((e, i) => {
      if (e && e.startType === "fixed" && e.startTime) {
        const ms = zonedWallClockToUtcMs(dayStr + "T" + e.startTime, tz);
        if (ms != null) anchors.push({ idx: i, ms });
      }
    });
    anchors.sort((x, y) => x.ms - y.ms || x.idx - y.idx);
    const nextAnchorAfter = (ms) => { for (const an of anchors) { if (an.ms > ms) return an.ms; } return null; };
    const schedPreset = fillerPresets.find((p) => Number(p.id) === Number(a.fillerPresetId)) || null;
    const blocks = [];
    function pushBlock(entryIdx, startMs, endMs, kind, payload) {
      if (!(endMs > startMs)) return null;
      const b = { entryIdx, startMs, endMs, kind, ...(payload || {}) };
      blocks.push(b);
      return b;
    }
    function emitFillerBlock(entryIdx, startMs, clips) {
      const secs = clips.reduce((t, c) => t + hmsToSeconds(c.durationString), 0);
      if (!(secs > 0)) return startMs;
      const agg = aggregateFillerBugsAuto(clips);
      pushBlock(entryIdx, startMs, startMs + secs * 1000, "filler", {
        title: clips.map((c) => String(c.title || "").replace(/^\[FILLER\] /, "")).join(" + ") || "Filler",
        playlist: clips,
        screenbugIds: agg.screenbugIds,
        hideGlobalBugs: agg.hideGlobalBugs,
      });
      return startMs + secs * 1000;
    }
    function trimLastBlockTo(ms) {
      const prev = blocks[blocks.length - 1];
      if (!prev) return;
      if (ms > prev.startMs) prev.endMs = ms;
      else blocks.pop();
      while (blocks.length && blocks[blocks.length - 1].endMs <= blocks[blocks.length - 1].startMs) blocks.pop();
    }
    function entryBugs(e) {
      return { screenbugIds: fbList(e.screenbugIds).map(Number).filter(isFinite), hideGlobalBugs: e.hideGlobalBugs === true };
    }
    function emitEntry(entryIdx, desiredStart, isFixed) {
      const e = entries[entryIdx];
      if (!e) return desiredStart;
      const limit = nextAnchorAfter(desiredStart);
      const isFloodEnt = e.startType === "flood" || e.playMode === "fill";
      const everyFolder = e.fillerMode === "every" && e.kind === "folder";
      let cursor = desiredStart;
      if (!everyFolder) {
        const pre = autoItemFillerClipsAuto(a, entryIdx, dayStr, cursor, "pre", null);
        if (pre.length) cursor = emitFillerBlock(-1, cursor, pre);
        if (limit != null && cursor >= limit) return cursor;
      }
      let fillTarget = null;
      if (isFloodEnt) fillTarget = limit != null ? Math.max(0, (limit - cursor) / 1000) : (hmsToSeconds(e.playDuration || "30:00") || 1800);
      else if (isFixed) fillTarget = limit != null ? Math.max(0, (limit - cursor) / 1000) : null;
      const c = autoEntryContentAuto(a, entryIdx, dayStr, fillTarget);
      if (!c) return cursor;
      const eb = entryBugs(e);
      if (c.playlist && c.playlist.length) {
        for (let vi = 0; vi < c.playlist.length; vi++) {
          const v = c.playlist[vi];
          if (everyFolder) {
            const preV = autoItemFillerClipsAuto(a, entryIdx, dayStr, cursor, "pre", vi);
            if (preV.length) cursor = emitFillerBlock(-1, cursor, preV);
            if (limit != null && cursor >= limit) break;
          }
          const vd = hmsToSeconds(v.durationString);
          if (!(vd > 0)) continue;
          let vend = cursor + vd * 1000;
          if (limit != null && vend > limit) vend = limit;
          pushBlock(entryIdx, cursor, vend, "video", { title: v.title || c.title, guide: c.guide, id: v.id, platform: v.platform, src: v.src, srcStart: v.srcStart, srcEnd: v.srcEnd, ...eb });
          cursor = vend;
          if (limit != null && cursor >= limit) break;
          if (everyFolder) {
            let postV = autoItemFillerClipsAuto(a, entryIdx, dayStr, cursor, "post", vi);
            if (limit != null) postV = trimClipsToSecsAuto(postV, (limit - cursor) / 1000);
            if (postV.length) cursor = emitFillerBlock(-1, cursor, postV);
            if (limit != null && cursor >= limit) break;
          }
        }
      } else {
        let vend = cursor + c.durSecs * 1000;
        if (limit != null && (isFloodEnt || e.playMode === "fill") && vend > limit) vend = limit;
        pushBlock(entryIdx, cursor, vend, c.kind, { title: c.title, playlist: null, guide: c.guide, id: c.id, platform: c.platform, src: c.src, srcStart: c.srcStart, srcEnd: c.srcEnd, ...eb });
        cursor = vend;
      }
      if (!everyFolder) {
        let post = autoItemFillerClipsAuto(a, entryIdx, dayStr, cursor, "post", null);
        if (limit != null) post = trimClipsToSecsAuto(post, (limit - cursor) / 1000);
        if (post.length) cursor = emitFillerBlock(-1, cursor, post);
      }
      return cursor;
    }
    let cursor = dayStartMs;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      if (e.startType === "fixed" && e.startTime) {
        const startMs = zonedWallClockToUtcMs(dayStr + "T" + e.startTime, tz);
        if (startMs == null) continue;
        if (startMs < cursor) {
          trimLastBlockTo(startMs);
          cursor = startMs;
        } else if (startMs > cursor) {
          if (schedPreset) {
            const fpl = expandFillerToDurationAuto(schedPreset, (startMs - cursor) / 1000, hashSeedString(String(a.id) + ":" + dayStr + ":gap:" + i));
            if (fpl.length) {
              const fsecs = fpl.reduce((s, v) => s + hmsToSeconds(v.durationString), 0);
              pushBlock(-1, cursor, cursor + fsecs * 1000, "filler", { title: schedPreset.name || "Filler", playlist: fpl, screenbugIds: fbList(schedPreset.screenbugIds).map(Number).filter(isFinite), hideGlobalBugs: schedPreset.hideGlobalBugs === true });
              cursor += fsecs * 1000;
              if (cursor < startMs) cursor = startMs;
            } else cursor = startMs;
          } else cursor = startMs;
        }
        cursor = emitEntry(i, startMs, true);
      } else {
        cursor = emitEntry(i, cursor, false);
      }
    }
    return { dayStartMs, dayEndMs, blocks, hasFixed: anchors.length > 0 };
  }
  function blocksToClipsAuto(tl) {
    const out = [];
    for (const b of tl.blocks) {
      const total = (b.endMs - b.startMs) / 1000;
      if (Array.isArray(b.playlist) && b.playlist.length) {
        let cur = b.startMs;
        for (const v of b.playlist) {
          const d = hmsToSeconds(v && v.durationString);
          if (!(d > 0)) continue;
          const ca0 = Math.max(cur, tl.dayStartMs), ca1 = Math.min(cur + d * 1000, tl.dayEndMs);
          cur += d * 1000;
          if (ca1 - ca0 < 1500) continue;
          out.push({
            a0: ca0, a1: ca1, platform: v.platform, src: v.src, srcStart: v.srcStart,
            title: v.title || b.title || "Programme",
            item: {
              screenbugIds: Array.isArray(v.screenbugIds) ? v.screenbugIds.slice() : (b.screenbugIds || []),
              hideGlobalBugs: (v.hideGlobalBugs != null ? v.hideGlobalBugs : b.hideGlobalBugs) === true,
            },
            itemTotal: total,
          });
        }
      } else {
        const a0 = Math.max(b.startMs, tl.dayStartMs), a1 = Math.min(b.endMs, tl.dayEndMs);
        if (a1 - a0 < 1500) continue;
        out.push({
          a0, a1, platform: b.platform, src: b.src, srcStart: b.srcStart, title: b.title || "Programme",
          item: { screenbugIds: b.screenbugIds || [], hideGlobalBugs: b.hideGlobalBugs === true },
          itemTotal: total,
        });
      }
    }
    return out;
  }
  function autoDayClipsAuto(a, dayStr) {
    const tl = buildAutoDayTimelineAuto(a, dayStr);
    if (!tl || !tl.blocks.length) return [];
    const out = blocksToClipsAuto(tl);
    const lastEnd = tl.blocks[tl.blocks.length - 1].endMs;
    const totalMs = lastEnd - tl.dayStartMs;
    if (!(totalMs > 0)) return out;
    const shifted = (deltaMs) => blocksToClipsAuto({
      dayStartMs: tl.dayStartMs, dayEndMs: tl.dayEndMs,
      blocks: tl.blocks.map((b) => ({ ...b, startMs: b.startMs + deltaMs, endMs: b.endMs + deltaMs })),
    });
    if (a.tailMode === "repeat") {
      if (!tl.hasFixed) {
        for (let k = 1, guard = 0; guard < 10000; k++, guard++) {
          const delta = k * totalMs;
          if (tl.dayStartMs + delta >= tl.dayEndMs) break;
          out.push(...shifted(delta));
        }
      } else {
        const baseDelta = lastEnd - tl.dayStartMs;
        for (let k = 0, guard = 0; guard < 10000; k++, guard++) {
          const delta = baseDelta + k * totalMs;
          if (tl.dayStartMs + delta >= tl.dayEndMs) break;
          out.push(...shifted(delta));
        }
      }
    } else if (a.tailMode === "filler") {
      const preset = fillerPresets.find((p) => Number(p.id) === Number(a.fillerPresetId));
      if (preset) {
        const pool = fbList(preset.videoIds).map((id) => libById.get(Number(id))).filter((v) => v && v.type !== "folder");
        const ordered = seededShuffle(pool, hashSeedString("fillloop:" + String(a.id) + ":" + dayStr + ":tail"));
        let cur = lastEnd;
        let passes = 0;
        while (cur < tl.dayEndMs && ordered.length && passes++ < 5000) {
          let progressed = false;
          for (const v of ordered) {
            const d = hmsToSeconds(v.durationString);
            if (!(d > 0)) continue;
            progressed = true;
            const a1 = Math.min(cur + d * 1000, tl.dayEndMs);
            if (a1 - cur >= 1500) {
              out.push({
                a0: cur, a1, platform: v.platform, src: v.src, srcStart: v.srcStart,
                title: "[FILLER] " + (v.title || preset.name || "Filler"),
                item: { screenbugIds: fbList(preset.screenbugIds).map(Number).filter(isFinite), hideGlobalBugs: preset.hideGlobalBugs === true },
                itemTotal: d,
              });
            }
            cur += d * 1000;
            if (cur >= tl.dayEndMs) break;
          }
          if (!progressed) break;
        }
      }
    }
    return out;
  }

  // Flatten manual slots into clips [{a0,a1,seg fields..., item}]
  const clips = [];
  const schedule = fbList(rec.schedule)
    .map((it) => ({ it, t0: Number(it && it.airtimeTimestamp) || 0, dur: hmsToSeconds(it && it.durationString) }))
    .filter((x) => x.it && x.t0 > 0 && x.dur > 0)
    .sort((a, b) => a.t0 - b.t0);
  for (const { it, t0, dur } of schedule) {
    const t1 = t0 + dur * 1000;
    if (it.type === "folder" || (it.type !== "video" && Array.isArray(it.expandedPlaylist))) {
      let pl = fbList(it.expandedPlaylist);
      if (!pl.length) {
        const folder = libById.get(Number(it.libId != null ? it.libId : it.folderId));
        if (folder) pl = allFolderVideos(library, folder.id);
      }
      let cum = 0;
      for (const c of pl) {
        const cd = hmsToSeconds(c && c.durationString);
        if (!(cd > 0)) continue;
        clips.push({ a0: t0 + cum * 1000, a1: t0 + (cum + cd) * 1000, platform: c.platform, src: c.src, srcStart: c.srcStart, title: c.title || it.title || "Folder clip", item: it, itemTotal: dur });
        cum += cd;
      }
      if (!pl.length) clips.push({ a0: t0, a1: t1, platform: it.platform, src: it.src, title: it.title || "Folder", item: it, itemTotal: dur });
    } else {
      clips.push({ a0: t0, a1: t1, platform: it.platform, src: it.src, srcStart: it.srcStart, title: it.title || "Programme", item: it, itemTotal: dur });
    }
  }
  clips.sort((a, b) => a.a0 - b.a0);
  notes.manualClips = clips.length;

  // Automated schedules: expand each matching channel-timezone day that can
  // intersect the window (a few days back covers spill/tail loops), then
  // merge with manual priority — manual slots win outright, and among
  // overlapping automated clips the later-starting one wins (the watch
  // engine picks the session block with the latest block start).
  const autoRaw = [];
  for (const aRaw of fbList(rec.autoSchedules)) {
    const a = migrateAutoScheduleLocal(aRaw);
    if (!a || typeof a !== "object" || a.enabled === false) continue;
    const aItems = fbList(a.items);
    if (!aItems.length) continue;
    a.items = aItems;
    let dayStr = formatDateInZoneMs(startAt - 3 * 86400000, tz);
    // Day-expansion cost is linear in window length × auto schedules ×
    // channels, all inside prep. Cap at 45 days: no leg can render more than
    // ~a day of content inside the 330-min limit anyway, and an absurd
    // WINDOW_HOURS must not hang prep for hours. Flagged in notes.
    const guardMaxRaw = Math.ceil((windowEnd - (startAt - 3 * 86400000)) / 86400000) + 3;
    const guardMax = Math.min(guardMaxRaw, 45);
    if (guardMaxRaw > guardMax) notes.autoDaysTruncated = (notes.autoDaysTruncated || 0) + 1;
    for (let gi = 0; gi < guardMax; gi++) {
      const ds = zonedWallClockToUtcMs(dayStr + "T00:00", tz);
      if (ds == null || ds > windowEnd) break;
      if (autoScheduleMatchesDay(a, dayStr)) {
        for (const c of autoDayClipsAuto(a, dayStr)) autoRaw.push(c);
      }
      dayStr = addDaysToDayStr(dayStr, 1);
    }
  }
  function subtractSpansAuto(a0, a1, spans) {
    let pieces = [[a0, a1]];
    for (const [s, e] of spans) {
      const out = [];
      for (const [p0, p1] of pieces) {
        if (e <= p0 || s >= p1) { out.push([p0, p1]); continue; }
        if (s > p0) out.push([p0, s]);
        if (e < p1) out.push([e, p1]);
      }
      pieces = out;
      if (!pieces.length) break;
    }
    return pieces.filter((p) => p[1] - p[0] >= 1500);
  }
  const manualSpans = clips.map((c) => [c.a0, c.a1]);
  const claimedSpans = [];
  const autoPieces = [];
  const orderedAuto = autoRaw.filter((c) => c.a1 > startAt && c.a0 < windowEnd).sort((x, y) => y.a0 - x.a0);
  for (const c of orderedAuto) {
    const pieces = subtractSpansAuto(c.a0, c.a1, [...manualSpans, ...claimedSpans]);
    for (const [p0, p1] of pieces) {
      autoPieces.push({ ...c, pa0: p0, pa1: p1 });
      claimedSpans.push([p0, p1]);
    }
  }
  for (const p of autoPieces) clips.push(p);
  notes.autoClips = autoPieces.length;
  clips.sort((a, b) => ((a.pa0 != null ? a.pa0 : a.a0) - (b.pa0 != null ? b.pa0 : b.a0)));

  const segments = [];
  function addGap(a0, a1) {
    if (a1 - a0 < 1500) return;
    notes.gaps++;
    const b = rec.bumperAsset && typeof rec.bumperAsset === "object" ? rec.bumperAsset : {};
    const src = directSrc(b.platform, b.src);
    const base = { at: (a0 - startAt) / 1000, duration: (a1 - a0) / 1000, title: "Off air", bugs: bugsFor(null, (a1 - a0) / 1000) };
    if (src) { base.src = src; base.loop = true; base.title = "Bumper"; notes.burnableClips++; }
    else base.color = "#0b0b0b";
    segments.push(base);
  }
  function addClip(c) {
    const a0 = Math.max(c.pa0 != null ? c.pa0 : c.a0, startAt), a1 = Math.min(c.pa1 != null ? c.pa1 : c.a1, windowEnd);
    if (a1 - a0 < 1500) return;
    const into = (a0 - c.a0) / 1000;
    const dur = (a1 - a0) / 1000;
    const seg = { at: (a0 - startAt) / 1000, duration: dur, title: String(c.title || ""), bugs: bugsFor(c.item, (c.a1 - c.a0) / 1000) };
    // bug windows are relative to the whole slot; shift them into this clip
    if (into > 0) seg.bugs = seg.bugs.map((bg) => ({ ...bg, from: Math.max(0, bg.from - into), to: bg.to == null ? null : Math.max(0, bg.to - into) }));
    const src = directSrc(c.platform, c.src);
    if (src) {
      seg.src = src;
      const ss = (Number(c.srcStart) || 0) + into;
      if (ss > 0) seg.srcStart = ss;
      notes.burnableClips++;
    } else {
      seg.color = "#111418";
      if (c.src) notes.unburnableClips++;
    }
    segments.push(seg);
  }
  let cursor = startAt;
  for (const c of clips) {
    const effA0 = c.pa0 != null ? c.pa0 : c.a0, effA1 = c.pa1 != null ? c.pa1 : c.a1;
    if (effA1 <= cursor) continue;
    if (effA0 > cursor) addGap(cursor, Math.min(effA0, windowEnd));
    if (effA1 > cursor) { addClip(c); cursor = Math.max(cursor, effA1); }
    if (cursor >= windowEnd) break;
  }
  if (cursor < windowEnd) addGap(cursor, windowEnd);

  let ticker = null;
  const tk = rec.ticker && typeof rec.ticker === "object" ? rec.ticker : null;
  if (tk && tk.enabled && String(tk.messages || "").trim()) {
    ticker = {
      text: String(tk.messages).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join("   "),
      speedPxPerSec: Math.max(20, Math.round((Number(tk.speed) || 120) * (H / 540))),
      fontSize: Math.max(10, Math.round(H * (Number(tk.height) || 9) / 100 * 0.6)),
      color: tk.color || "white",
      position: tk.position === "top" ? "top" : "bottom",
    };
  }
  let clock = null;
  const ck = rec.digitalClock && typeof rec.digitalClock === "object" ? rec.digitalClock : null;
  if (ck && ck.enabled) {
    const pos = String(ck.position || "bottom-right");
    clock = {
      enabled: true,
      timezone: rec.channelTimezone || "UTC",
      format: "HH:MM",
      xPct: pos.includes("left") ? 2 + (Number(ck.offsetX) || 0) : pos.includes("center") ? 40 : Math.max(0, 76 - (Number(ck.offsetX) || 0)),
      yPct: pos.includes("top") ? 4 + (Number(ck.offsetY) || 0) : Math.max(0, 90 - (Number(ck.offsetY) || 0)),
      fontSize: Math.max(10, Math.round(H * (Number(ck.size) || 6) / 100)),
      color: ck.color || "white",
    };
  }

  const manifest = {
    title: rec.channelName || "",
    startAt: new Date(startAt).toISOString(),
    width: W, height: H, fps: 25,
    mismatch: ["fit", "fill", "stretch"].includes(rec.channelMismatchBehavior) ? rec.channelMismatchBehavior : "fit",
    videoBitrate: o.bitrate || (H > 576 ? "2500k" : H > 432 ? "1400k" : "800k"),
    audioBitrate: "128k", preset: "veryfast",
    segmentSeconds: Number(o.segmentSeconds) || 6,
    timezone: rec.channelTimezone || "UTC",
    ticker, clock, segments,
  };
  return { manifest, notes };
}

// ---------- CLI main ----------

function isMain() {
  try { return !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch (e) { return false; }
}

async function main() {
  const argv = process.argv.slice(2);
  const VALUE_FLAGS = new Set(["--firebase", "--out", "--summary", "--hours", "--max-height", "--bitrate", "--segment-seconds", "--start-hour", "--lead-hours", "--only", "--font", "--renderer", "--start-at", "--live-base", "--live-archive", "--live-persistent", "--tile-hours"]);
  const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt; };
  const flag = (n) => argv.includes(n);
  const firebase = String(opt("--firebase", process.env.FIREBASE_DB_URL || "")).replace(/\/+$/, "");
  if (!firebase) { console.error("render-all-channels: --firebase <db-url> (or FIREBASE_DB_URL) is required"); process.exit(2); }
  const outRoot = path.resolve(opt("--out", "hls-all-out"));
  const summaryPath = path.resolve(opt("--summary", "hls-all-summary.json"));
  const durationSec = Math.max(60, Math.round(Number(opt("--hours", "1")) * 3600));
  const startHour = Math.min(23, Math.max(0, Number(opt("--start-hour", "6")) || 0));
  const leadMs = Math.max(0, Number(opt("--lead-hours", "20")) * 3600 * 1000);
  const only = String(opt("--only", "")).split(",").map((s) => s.trim()).filter(Boolean);
  const publicOnly = flag("--public-only");
  const listOnly = flag("--list-only");
  const liveBase = String(opt("--live-base", process.env.HLS_WORKER_URL || "")).replace(/\/+$/, "");
  const liveArchive = String(opt("--live-archive", process.env.HLS_LIVE_ARCHIVE || "")).trim();
  // Persistent IA item per channel ("<slug>-live", same URL forever) instead
  // of a new quarantined item per window. Opt-in via env HLS_LIVE_PERSISTENT=1
  // (repo variable) so partially-updated file sets keep matching behaviour.
  const livePersistent = liveArchive && ["1", "true", "yes"].includes(String(opt("--live-persistent", process.env.HLS_LIVE_PERSISTENT || "")).trim().toLowerCase());
  const renderer = path.resolve(opt("--renderer", path.join(path.dirname(fileURLToPath(import.meta.url)), "render-channel-hls.mjs")));
  if (!listOnly && !fs.existsSync(renderer)) {
    console.error("render-all-channels: renderer not found at " + renderer + " — render-channel-hls.mjs must sit in the repo root next to render-all-channels.mjs with exactly that name (prep/list-only passes without it, which is why every Stream leg then fails immediately)");
    process.exit(1);
  }

  const now = Date.now();
  let startAt;
  const startAtOpt = String(opt("--start-at", "")).trim();
  if (startAtOpt) {
    startAt = Date.parse(startAtOpt);
    if (!isFinite(startAt)) { console.error("render-all-channels: --start-at must be an ISO datetime, e.g. 2026-12-22T06:00:00Z"); process.exit(2); }
  } else if (Number(opt("--tile-hours", "0")) > 0) {
    // 24/7 tiling: windows are consecutive epoch-aligned blocks of
    // --tile-hours (set --hours to the same value). The next run (cron every
    // tile-hours) announces the following block before it starts airing.
    startAt = tileStartAt(now, Number(opt("--tile-hours", "0")), leadMs);
  } else {
    startAt = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate(), startHour, 0, 0);
    while (startAt < now + leadMs) startAt += 86400000;
  }
  const stamp = new Date(startAt).toISOString().slice(0, 10).replace(/-/g, "");
  const streamStamp = stamp + "-" + String(Math.floor(startAt / 1000) % 100000);
  const liveUrlFor = (slug) => liveBase
    ? liveBase + "/hls/" + slug + "/" + streamStamp + "/index.m3u8"
    : liveArchive ? "https://archive.org/download/" + (livePersistent ? slug + "-live" : slug + "-" + streamStamp) + "/index.m3u8" : null;
  const expiresAt = startAt + durationSec * 1000;
  console.log("window: " + new Date(startAt).toISOString() + " → " + new Date(expiresAt).toISOString() + " (" + durationSec + "s) stamp " + stamp);

  const fetchTimeout = async (url, ms) => {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms);
    try { return await fetch(url, { signal: c.signal }); } finally { clearTimeout(t); }
  };
  const listUrl = firebase + (only.length === 1 ? "/channels/" + encodeURIComponent(only[0]) + ".json" : "/channels.json");
  console.log("fetching channels from Firebase...");
  let res = null;
  for (let attempt = 1; attempt <= 2 && !res; attempt++) {
    try { res = await fetchTimeout(listUrl, 30000); }
    catch (e) {
      console.error("fetch channels attempt " + attempt + " failed (" + e.message + ")");
      if (attempt === 2) { console.error("render-all-channels: cannot reach Firebase at " + firebase + " — check FIREBASE_DB_URL"); process.exit(1); }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  if (!res.ok) { console.error("render-all-channels: fetch channels failed HTTP " + res.status); process.exit(1); }
  let data = await res.json();
  let entries;
  if (only.length === 1) entries = (data && typeof data === "object") ? [[only[0], data]] : [];
  else entries = data && typeof data === "object" ? Object.entries(data).sort((a, b) => String(a[0]).localeCompare(String(b[0]))) : [];
  if (only.length > 1) entries = entries.filter(([id]) => only.includes(id));
  console.log(entries.length + " channel record(s) fetched");
  if (liveBase && !listOnly) {
    try {
      const hr = await fetchTimeout(liveBase + "/", 15000);
      if (!hr.ok) { console.error("render-all-channels: live base " + liveBase + " answered HTTP " + hr.status); process.exit(1); }
      console.log("live base OK: " + liveBase);
    } catch (e) {
      console.error("render-all-channels: cannot reach live base " + liveBase + " (" + e.message + ") — check --live-base / HLS_WORKER_URL");
      process.exit(1);
    }
  }

  const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-hls-manifests-"));
  const summary = { startAt, expiresAt, stamp, channels: [] };
  const sourceCache = new Map(); // shared across channels during prep preflight
  let rendered = 0, failed = 0, skipped = 0;

  for (const [rawId, rec] of entries) {
    const id = String(rawId);
    if (!rec || typeof rec !== "object") { skipped++; continue; }
    if (publicOnly && (rec.isPrivate === true || rec.channelVisibility === "private")) { console.log(id + ": skipped (private)"); skipped++; continue; }
    console.log(id + ": building manifest...");
    const { manifest, notes } = buildChannelManifest(rec, {
      startAt, durationSec,
      maxHeight: Number(opt("--max-height", "480")),
      bitrate: opt("--bitrate", null),
      segmentSeconds: Number(opt("--segment-seconds", "6")),
    });
    if (notes.burnableClips === 0) {
      console.log(id + ": skipped (no burnable direct sources or bumper in window; manualClips=" + notes.manualClips + ", autoClips=" + notes.autoClips + ", autoSchedules=" + notes.autoSchedules + ")");
      skipped++;
      continue;
    }
    const slug = slugSafe(id);
    if (listOnly) {
      let deadNote = "";
      if (!flag("--no-check-sources")) {
        const chk = await checkManifestSources(manifest, sourceCache);
        notes.sourcesChecked = chk.checked;
        notes.deadSources = chk.dead;
        for (const d of chk.dead) console.log(id + ": source check FAILED (HTTP " + (d.status || "?") + (d.error ? " " + d.error : "") + ") " + d.url + " — segment(s): " + d.segments.join(", ") + " (renderer will slate these if ffmpeg also fails; fix or remove the source in Studio)");
        if (chk.dead.length) deadNote = ", " + chk.dead.length + " dead source(s) — see lines above";
        else if (chk.checked) deadNote = ", sources checked OK (" + chk.checked + ")";
      }
      console.log(id + ": renderable (" + manifest.segments.length + " segment(s), " + notes.burnableClips + " burnable" + deadNote + (notes.autoDaysTruncated ? ", auto-expansion truncated at 45 days — window too large" : "") + ")");
      summary.channels.push({ channelId: id, slug, path: slug + "/" + stamp + "/index.m3u8", liveUrl: liveUrlFor(slug), startAt, expiresAt, notes });
      continue;
    }
    const mFile = path.join(manifestDir, slug + ".json");
    fs.writeFileSync(mFile, JSON.stringify(manifest, null, 2));
    const cOut = path.join(outRoot, slug, stamp);
    console.log(id + ": rendering " + manifest.segments.length + " segments (" + notes.burnableClips + " burnable, " + notes.unburnableClips + " unburnable timed slates, " + notes.manualClips + " manual + " + notes.autoClips + " automated clip(s) from " + notes.autoSchedules + " auto schedule(s))");
    let liveUrl = null;
    if (liveBase || liveArchive) {
      liveUrl = liveUrlFor(slug);
      // Do NOT point Firebase at the URL yet: players that connect before the
      // first chunk is being served fail permanently. The renderer PATCHes
      // hls itself (see --firebase/--channel-id below) once the first chunk
      // is verifiably visible at the announced URL, and logs the ready line.
      console.log(id + ": will point live HLS at " + liveUrl + " once the first chunk is live");
    }
    const rArgs = [renderer, mFile, "--out", cOut, "--start-at", new Date(startAt).toISOString()];
    const font = opt("--font", null);
    if (font) rArgs.push("--font", font);
    if (liveBase) rArgs.push("--live-upload", liveBase, "--channel", slug, "--window-stamp", streamStamp, "--firebase", firebase, "--channel-id", id);
    else if (liveArchive) { rArgs.push("--live-archive", "1", "--channel", slug, "--window-stamp", streamStamp, "--firebase", firebase, "--channel-id", id); if (livePersistent) rArgs.push("--live-item", slug + "-live"); }
    if (flag("--dry-run")) rArgs.push("--dry-run");
    const r = spawnSync(process.execPath, rArgs, { stdio: "inherit", timeout: 5 * 3600 * 1000 });
    if (r.status === 0) {
      rendered++;
      summary.channels.push({ channelId: id, slug, path: slug + "/" + stamp + "/index.m3u8", liveUrl, startAt, expiresAt, notes });
    } else {
      failed++;
      console.error(id + ": renderer failed (exit " + r.status + (r.error ? ", error: " + r.error.message : "") + (r.signal ? ", signal: " + r.signal : "") + ") — continuing with other channels");
    }
  }
  try { fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2)); } catch (e) {}
  if (listOnly) {
    console.log("list-only: " + summary.channels.length + " renderable channel(s), skipped=" + skipped + " summary=" + summaryPath);
    return;
  }
  console.log("done: rendered=" + rendered + " skipped=" + skipped + " failed=" + failed + " summary=" + summaryPath);
  if (rendered === 0) process.exit(1);
}

if (isMain()) main().catch((e) => { console.error("render-all-channels: " + (e && e.message ? e.message : String(e))); process.exit(1); });
