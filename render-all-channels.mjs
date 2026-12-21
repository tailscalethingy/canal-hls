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
// Scope notes (v1): expansion follows the *manual* schedule exactly.
// Automated (day-template) schedules are not re-expanded here yet — a
// channel with only automated programmes renders its bumper/off-air slate
// for the window (still a valid feed, and the fallback engine covers the
// gap after it expires). YouTube/Vimeo slots become timed slates so the
// burned timeline stays aligned with the guide. Per-channel notes are
// printed and included in the summary.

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
  const bugs = fbList(rec.screenbugs).filter((b) => b && typeof b === "object" && b.imageUrl);
  const globalBugs = bugs.filter((b) => !b.scope || b.scope === "global");
  const notes = { manualClips: 0, burnableClips: 0, unburnableClips: 0, autoSchedules: fbList(rec.autoSchedules).length, gaps: 0 };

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
    const a0 = Math.max(c.a0, startAt), a1 = Math.min(c.a1, windowEnd);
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
    if (c.a1 <= cursor) continue;
    if (c.a0 > cursor) addGap(cursor, Math.min(c.a0, windowEnd));
    if (c.a1 > cursor) { addClip(c); cursor = Math.max(cursor, c.a1); }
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
  const VALUE_FLAGS = new Set(["--firebase", "--out", "--summary", "--hours", "--max-height", "--bitrate", "--segment-seconds", "--start-hour", "--lead-hours", "--only", "--font", "--renderer", "--start-at", "--live-base", "--live-archive"]);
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
  const renderer = path.resolve(opt("--renderer", path.join(path.dirname(fileURLToPath(import.meta.url)), "render-channel-hls.mjs")));

  const now = Date.now();
  let startAt;
  const startAtOpt = String(opt("--start-at", "")).trim();
  if (startAtOpt) {
    startAt = Date.parse(startAtOpt);
    if (!isFinite(startAt)) { console.error("render-all-channels: --start-at must be an ISO datetime, e.g. 2026-12-22T06:00:00Z"); process.exit(2); }
  } else {
    startAt = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate(), startHour, 0, 0);
    while (startAt < now + leadMs) startAt += 86400000;
  }
  const stamp = new Date(startAt).toISOString().slice(0, 10).replace(/-/g, "");
  const streamStamp = stamp + "-" + String(Math.floor(startAt / 1000) % 100000);
  const liveUrlFor = (slug) => liveBase
    ? liveBase + "/hls/" + slug + "/" + streamStamp + "/index.m3u8"
    : liveArchive ? "https://archive.org/download/" + slug + "-" + streamStamp + "/index.m3u8" : null;
  const expiresAt = startAt + durationSec * 1000;
  console.log("window: " + new Date(startAt).toISOString() + " → " + new Date(expiresAt).toISOString() + " (" + durationSec + "s) stamp " + stamp);

  const listUrl = firebase + (only.length === 1 ? "/channels/" + encodeURIComponent(only[0]) + ".json" : "/channels.json");
  const res = await fetch(listUrl);
  if (!res.ok) { console.error("render-all-channels: fetch channels failed HTTP " + res.status); process.exit(1); }
  let data = await res.json();
  let entries;
  if (only.length === 1) entries = (data && typeof data === "object") ? [[only[0], data]] : [];
  else entries = data && typeof data === "object" ? Object.entries(data).sort((a, b) => String(a[0]).localeCompare(String(b[0]))) : [];
  if (only.length > 1) entries = entries.filter(([id]) => only.includes(id));
  console.log(entries.length + " channel record(s) fetched");
  if (liveBase && !listOnly) {
    try {
      const hr = await fetch(liveBase + "/");
      if (!hr.ok) { console.error("render-all-channels: live base " + liveBase + " answered HTTP " + hr.status); process.exit(1); }
      console.log("live base OK: " + liveBase);
    } catch (e) {
      console.error("render-all-channels: cannot reach live base " + liveBase + " (" + e.message + ") — check --live-base / HLS_WORKER_URL");
      process.exit(1);
    }
  }

  const manifestDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-hls-manifests-"));
  const summary = { startAt, expiresAt, stamp, channels: [] };
  let rendered = 0, failed = 0, skipped = 0;

  for (const [rawId, rec] of entries) {
    const id = String(rawId);
    if (!rec || typeof rec !== "object") { skipped++; continue; }
    if (publicOnly && (rec.isPrivate === true || rec.channelVisibility === "private")) { console.log(id + ": skipped (private)"); skipped++; continue; }
    const { manifest, notes } = buildChannelManifest(rec, {
      startAt, durationSec,
      maxHeight: Number(opt("--max-height", "480")),
      bitrate: opt("--bitrate", null),
      segmentSeconds: Number(opt("--segment-seconds", "6")),
    });
    if (notes.burnableClips === 0) {
      console.log(id + ": skipped (no burnable direct sources or bumper in window; manualClips=" + notes.manualClips + ", autoSchedules=" + notes.autoSchedules + ")");
      skipped++;
      continue;
    }
    const slug = slugSafe(id);
    if (listOnly) {
      summary.channels.push({ channelId: id, slug, path: slug + "/" + stamp + "/index.m3u8", liveUrl: liveUrlFor(slug), startAt, expiresAt, notes });
      continue;
    }
    const mFile = path.join(manifestDir, slug + ".json");
    fs.writeFileSync(mFile, JSON.stringify(manifest, null, 2));
    const cOut = path.join(outRoot, slug, stamp);
    console.log(id + ": rendering " + manifest.segments.length + " segments (" + notes.burnableClips + " burnable, " + notes.unburnableClips + " unburnable timed slates, " + notes.autoSchedules + " auto schedule(s) not expanded)");
    let liveUrl = null;
    if (liveBase || liveArchive) {
      liveUrl = liveUrlFor(slug);
      try {
        const pr = await fetch(firebase + "/channels/" + encodeURIComponent(id) + "/hls.json", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: liveUrl, startAt, expiresAt }),
        });
        console.log(id + ": pointed live HLS at " + liveUrl + " HTTP " + pr.status);
        if (!pr.ok) console.error(id + ": announce PATCH failed HTTP " + pr.status);
      } catch (e) {
        console.error(id + ": announce PATCH failed (" + e.message + ") — streaming anyway");
      }
    }
    const rArgs = [renderer, mFile, "--out", cOut, "--start-at", new Date(startAt).toISOString()];
    const font = opt("--font", null);
    if (font) rArgs.push("--font", font);
    if (liveBase) rArgs.push("--live-upload", liveBase, "--channel", slug, "--window-stamp", streamStamp);
    else if (liveArchive) rArgs.push("--live-archive", "1", "--channel", slug, "--window-stamp", streamStamp);
    if (flag("--dry-run")) rArgs.push("--dry-run");
    const r = spawnSync(process.execPath, rArgs, { stdio: "inherit", timeout: 5 * 3600 * 1000 });
    if (r.status === 0) {
      rendered++;
      summary.channels.push({ channelId: id, slug, path: slug + "/" + stamp + "/index.m3u8", liveUrl, startAt, expiresAt, notes });
    } else {
      failed++;
      console.error(id + ": renderer failed (exit " + r.status + ") — continuing with other channels");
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
