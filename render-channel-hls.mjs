#!/usr/bin/env node
// render-channel-hls.mjs — pre-render a Canal Creator schedule window into a
// single burned-in HLS playlist. No 24/7 server: you (or a scheduled job) run
// this in bursts, ahead of air time, and viewers just play the .m3u8.
//
//   node render-channel-hls.mjs manifest.json [--out DIR] [--dry-run]
//       [--upload https://your-worker.workers.dev --channel my-channel]
//       [--token-env UPLOAD_TOKEN] [--keep-work]
//
// Requires ffmpeg + ffprobe on PATH (https://ffmpeg.org/download.html).
// Sources must be direct files/URLs you have the rights to — YouTube/Vimeo
// embeds cannot be captured or re-encoded, so list those as slates or leave
// them to the normal watch-page player (HLS off / after the window expires).
//
// Manifest highlights (see manifest.example.json):
//   startAt      ISO datetime the window starts airing
//   width/height/fps/videoBitrate/audioBitrate/preset/segmentSeconds
//   ticker       {text, speedPxPerSec, fontSize, color, position} or null
//   clock        {enabled, timezone, format "HH:MM"|"HH:MM:SS", xPct, yPct,
//                 fontSize, color} or null (burned from per-minute images;
//                 with HH:MM:SS the seconds read :00 — minute-accurate)
//   segments[]   {at, duration, src, srcStart, title,
//                 bugs:[{src,x,y,w,opacity,from,to}]}  (x/y/w in % of frame;
//                 at = seconds offset, ISO absolute, or omitted = next slot;
//                 no src = colour slate; gaps between segments auto-slate)

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(["--out", "--upload", "--channel", "--token-env", "--font", "--window-stamp", "--start-at", "--state-file", "--live-upload", "--live-archive", "--firebase", "--channel-id", "--live-buffer-chunks", "--live-direct-url"]);
let manifestPath = null;
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.has(args[i])) { i++; continue; }
  if (!args[i].startsWith("--") && !manifestPath) manifestPath = args[i];
}
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt; };
const flag = (name) => args.includes(name);
const DRY = flag("--dry-run");
const KEEP_WORK = flag("--keep-work");
const UPLOAD = opt("--upload", null);
const CHANNEL = opt("--channel", "channel");
const TOKEN_ENV = opt("--token-env", "UPLOAD_TOKEN");
const FONT_OPT = opt("--font", null);
const LIVE = String(opt("--live-upload", "") || "").replace(/\/+$/, "");
const LIVE_ARCHIVE = flag("--live-archive");
const ANNOUNCE_FIREBASE = String(opt("--firebase", "") || "").replace(/\/+$/, "");
const ANNOUNCE_CHANNEL = String(opt("--channel-id", "") || "");
// Announce "ready" only once this many chunks are actually being served
// (default 20 = ~2min at 6s segments): IA serving advances in bursty sync
// batches minutes apart, so a player joining at the first chunk drains its
// buffer in one segment and freezes at the edge. Joining with ~2min of
// already-served buffer keeps playback progressing between sync batches.
const LIVE_BUFFER_CHUNKS = Math.max(1, parseInt(opt("--live-buffer-chunks", process.env.HLS_LIVE_BUFFER_CHUNKS || "20"), 10) || 20);

function fail(msg) { console.error("render-channel-hls: " + msg); process.exit(1); }
function warn(msg) { console.warn("warning: " + msg); }
if (!manifestPath) fail("usage: node render-channel-hls.mjs <manifest.json> [--out DIR] [--dry-run] [--upload URL --channel ID]");

let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
catch (e) { fail("could not read manifest " + manifestPath + ": " + e.message); }

const startAt = Date.parse(opt("--start-at", manifest.startAt || ""));
if (!isFinite(startAt)) fail("manifest.startAt (or --start-at) must be an ISO datetime, e.g. 2026-12-21T18:00:00Z");
const W = Math.max(160, Math.round(Number(manifest.width) || 1280));
const H = Math.max(90, Math.round(Number(manifest.height) || 720));
const FPS = Math.min(60, Math.max(1, Number(manifest.fps) || 25));
const PRESET = String(manifest.preset || "veryfast");
const VBIT = String(manifest.videoBitrate || "2500k");
const ABIT = String(manifest.audioBitrate || "128k");
const SEG_SEC = Math.max(2, Number(manifest.segmentSeconds) || 6);
const MISMATCH = ["fit", "fill", "stretch"].includes(manifest.mismatch) ? manifest.mismatch : "fit";
const stamp = new Date(startAt).toISOString().replace(/[-:T]/g, "").slice(0, 12);
const channelSlug = String(CHANNEL).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "channel";
const outDir = path.resolve(opt("--out", path.join("hls-out", channelSlug + "-" + stamp)));
const workDir = path.join(outDir, "_work");
const clockDir = path.join(workDir, "clock");
const imageDir = path.join(workDir, "images");
const BUG_LOCAL = new Map(); // remote bug URL -> downloaded local file
const LIVE_STAMP = opt("--window-stamp", new Date(startAt).toISOString().slice(0, 10).replace(/-/g, "") + "-" + String(Math.floor(startAt / 1000) % 100000));
const LIVE_PREFIX = channelSlug + "/" + LIVE_STAMP;
const LIVE_ID = channelSlug + "-" + LIVE_STAMP;
// Player-facing playlist URL. Always archive.org/download/... for IA: it is
// the proven-playable URL in VLC/hls.js, and the workflow point job PATCHes
// the same form at leg end. The direct item-server URL is used only as an
// announce PROBE (it 403s while a new item is pending sync, and has never
// been verified in VLC) — never announced. --live-direct-url /
// HLS_LIVE_DIRECT_URL is retained for removal compatibility and currently
// has no effect on the announced URL.
let LIVE_URL = LIVE_ARCHIVE
  ? "https://archive.org/download/" + LIVE_ID + "/index.m3u8"
  : LIVE ? LIVE + "/hls/" + LIVE_PREFIX + "/index.m3u8" : null;
const LIVE_DIRECT = String(opt("--live-direct-url", process.env.HLS_LIVE_DIRECT_URL || "1")).toLowerCase() !== "0";
const liveEntries = []; // {name, duration, discontinuity}
let liveNextChunk = 0;
let liveUploadChain = Promise.resolve();
let liveUploadError = null;
// Single background worker uploading queued chunks in order (chunk PUT ->
// playlist publish). Segments enqueue chunks as ffmpeg writes them and start
// encoding the next programme immediately when ffmpeg closes, instead of
// idling with the encoder stopped while the previous segment's backlog
// uploads. item = {local, duration, discontinuity, entry?}; duration may be
// corrected by the segment-close handler before/after the entry is created.
function enqueueLiveUpload(item) {
  const task = async () => {
    const name = String(liveNextChunk).padStart(5, "0") + ".ts";
    const entry = { name, duration: item.duration || SEG_SEC, discontinuity: !!item.discontinuity };
    await putLiveRetry(LIVE_PREFIX + "/" + name, fs.readFileSync(item.local), "video/mp2t");
    item.entry = entry;
    liveEntries.push(entry);
    liveNextChunk++;
    await publishLivePlaylist(false);
    console.log("  live uploaded " + name);
  };
  liveUploadChain = liveUploadChain.then(task).catch((e) => { if (!liveUploadError) liveUploadError = e; });
  return liveUploadChain;
}
let liveVerifyWant = "", liveVerifyBusy = false;
let liveAnnounced = false;
let liveDirectUrl = null, liveDirectBase = null, liveDirectTriedAt = 0; // IA item server playlist (fresher than the download CDN)
let liveMetaFiles = []; // filenames from the last IA metadata fetch (another visibility signal)

function parseAtSec(at, prevEnd) {
  if (at == null || at === "") return prevEnd;
  if (typeof at === "number" && isFinite(at)) return at;
  const s = String(at).trim();
  const hm = s.match(/^(\d+):([0-5]\d)(?::([0-5]\d(?:\.\d+)?))?$/);
  if (hm) return Number(hm[1]) * 3600 + Number(hm[2]) * 60 + Number(hm[3] || 0);
  const ms = Date.parse(s);
  if (isFinite(ms)) return (ms - startAt) / 1000;
  fail("segment.at not understood: " + JSON.stringify(at) + " (use seconds offset, HH:MM:SS offset, or ISO datetime)");
  return prevEnd;
}
function probe(src) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", src], { encoding: "utf8", timeout: 60000 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout || "{}"); } catch (e) { return null; }
}
function findFont() {
  if (FONT_OPT) return fs.existsSync(FONT_OPT) ? FONT_OPT : null;
  if (process.env.HLS_FONT && fs.existsSync(process.env.HLS_FONT)) return process.env.HLS_FONT;
  const candidates = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:\\Windows\\Fonts\\arialbd.ttf",
    "C:\\Windows\\Fonts\\arial.ttf",
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}
const FONT = findFont();
if ((manifest.ticker || (manifest.clock && manifest.clock.enabled)) && !FONT && !DRY)
  warn("no font found for burned ticker/clock (pass --font PATH or set HLS_FONT) — those overlays will be skipped");
if ((manifest.ticker || (manifest.clock && manifest.clock.enabled)) && !FONT && DRY)
  warn("no font found (dry-run) — ticker/clock would be skipped without --font");

function fmtClock(ms, tz, withSec) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz || "UTC", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(new Date(ms));
    const g = (t) => { const p = parts.find((x) => x.type === t); return p ? p.value : "00"; };
    return g("hour") + ":" + g("minute") + (withSec ? ":" + "00" : ""); // per-minute images: seconds are :00
  } catch (e) { return "00:00"; }
}
function escFilterPath(p) { return String(p).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'"); }
function escDrawText(s) { return String(s).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/%/g, "\\%"); }

// ---- normalise + gap-fill the segment list ----
const rawSegs = Array.isArray(manifest.segments) ? manifest.segments : [];
if (!rawSegs.length) fail("manifest.segments is empty");
let cursor = 0;
const segs = [];
for (const [i, s] of rawSegs.entries()) {
  const at = parseAtSec(s.at, cursor);
  let dur = Number(s.duration) || 0;
  if (!dur && s.src) { const pr = probe(String(s.src)); dur = pr && pr.format && pr.format.duration ? Math.floor(Number(pr.format.duration)) : 0; }
  if (!(dur > 0)) fail("segment " + i + " (" + (s.title || s.src || "slate") + ") needs a positive duration");
  if (Math.abs(at - cursor) > 0.5) {
    if (at < cursor - 0.5) fail("segment " + i + " overlaps the previous one (at=" + at + "s, previous ends " + cursor + "s)");
    segs.push({ at: cursor, duration: at - cursor, src: null, title: "Off air", bugs: [], _gap: true });
  }
  segs.push({ ...s, at, duration: dur, _index: segs.length });
  cursor = at + dur;
}
const totalDur = cursor;
const expiresAt = startAt + totalDur * 1000;
for (const s of segs) { s.airStartISO = new Date(startAt + s.at * 1000).toISOString(); s.airEndISO = new Date(startAt + (s.at + s.duration) * 1000).toISOString(); }

function clockMinutesFor(seg) {
  const ck = manifest.clock;
  if (!ck || !ck.enabled || !FONT) return [];
  const airStart = startAt + seg.at * 1000, airEnd = airStart + seg.duration * 1000;
  const withSec = String(ck.format || "HH:MM").includes("SS");
  const out = [];
  let t = Math.floor(airStart / 60000) * 60000;
  for (; t < airEnd; t += 60000) {
    const from = Math.max(0, (t - airStart) / 1000);
    const to = Math.min(seg.duration, (t + 60000 - airStart) / 1000);
    if (to > from) out.push({ label: fmtClock(t, ck.timezone || manifest.timezone, withSec), from, to });
  }
  return out.length > 240 ? null : out; // null = too many minutes for one segment; caller warns
}

function ensureClockPng(label, fontSize, color) {
  const wpx = Math.max(80, Math.ceil(label.length * fontSize * 0.66) + 20);
  const hpx = Math.ceil(fontSize * 1.7);
  const name = "clock_" + label.replace(/[^0-9]+/g, "") + "_" + fontSize + ".png";
  const file = path.join(clockDir, name);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(clockDir, { recursive: true });
    const vf = "drawtext=fontfile='" + escFilterPath(FONT) + "':text='" + escDrawText(label) + "':fontsize=" + fontSize + ":fontcolor=" + escDrawText(color || "white") + ":x=10:y=(h-text_h)/2,format=rgba";
    const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black@0.0:s=" + wpx + "x" + hpx, "-vf", vf, "-frames:v", "1", file], { encoding: "utf8", timeout: 60000 });
    if (r.status !== 0) { warn("clock image failed for " + label + ": " + String(r.stderr || "").slice(0, 300)); return null; }
  }
  return file;
}

async function materializeRemoteImages() {
  if (DRY) return;
  const urls = new Set();
  for (const s of segs) for (const b of s.bugs || []) {
    if (b && b.src && /^https?:\/\//i.test(String(b.src))) urls.add(String(b.src));
  }
  let i = 0;
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const type = String(res.headers.get("content-type") || "").toLowerCase();
      let ext = (String(url).split(/[?#]/)[0].match(/\.(png|jpe?g|gif|webp|bmp|avif)$/i) || [])[1] || "";
      if (!ext) ext = type.includes("png") ? "png" : type.includes("jpeg") || type.includes("jpg") ? "jpg" : type.includes("gif") ? "gif" : type.includes("webp") ? "webp" : "png";
      fs.mkdirSync(imageDir, { recursive: true });
      const file = path.join(imageDir, "bug-" + i++ + "." + ext.toLowerCase());
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      BUG_LOCAL.set(url, file);
      console.log("downloaded bug image: " + url + " -> " + path.basename(file));
    } catch (e) {
      warn("could not download bug image " + url + " (" + e.message + "); using remote URL");
    }
  }
}

function stillImageInputArgs(src, duration, framerate = FPS) {
  const clean = String(src).split(/[?#]/)[0].toLowerCase();
  // Animated image formats already carry multiple frames, so use generic
  // stream looping. Still images (including extensionless CDN URLs, which
  // FFmpeg otherwise probes as a one-frame png/jpeg demuxer that rejects
  // "-loop") must be forced through image2, whose loop option repeats them.
  if (/\.(gif|webp)$/.test(clean)) return ["-stream_loop", "-1", "-t", String(duration), "-i", String(src)];
  return ["-f", "image2", "-loop", "1", "-framerate", String(framerate), "-t", String(duration), "-i", String(src)];
}

function buildSegmentArgs(seg, intermediate, streamDir = null) {
  const inputs = [];
  let nInputs = 0;
  let hasAudio = false;
  if (seg.src) {
    const p = probe(String(seg.src));
    hasAudio = !!(p && Array.isArray(p.streams) && p.streams.some((st) => st.codec_type === "audio"));
    if (!p) warn("could not probe " + seg.src + " (assuming it has audio; ffmpeg will say if not)");
    inputs.push(...(seg.loop ? ["-stream_loop", "-1"] : []), ...(seg.srcStart ? ["-ss", String(seg.srcStart)] : []), "-t", String(seg.duration), "-i", String(seg.src)); nInputs++;
  } else {
    const col = String(seg.color || "#000000").replace("#", "0x");
    inputs.push("-f", "lavfi", "-i", "color=c=" + col + ":s=" + W + "x" + H + ":r=" + FPS + ":d=" + seg.duration); nInputs++;
  }
  const bugIdx = [];
  (seg.bugs || []).forEach((b) => { if (b && b.src) { bugIdx.push(nInputs); inputs.push(...stillImageInputArgs(BUG_LOCAL.get(String(b.src)) || b.src, seg.duration)); nInputs++; } });
  const clockMins = clockMinutesFor(seg);
  if (clockMins === null) warn("segment " + seg._index + ": clock skipped (too many minutes in one segment)");
  const clockIdx = [];
  if (clockMins && clockMins.length) {
    const fsPx = Math.max(10, Math.round(Number((manifest.clock || {}).fontSize) || H * 0.045));
    for (const m of clockMins) {
      const png = ensureClockPng(m.label, fsPx, (manifest.clock || {}).color);
      if (png) { m._input = nInputs; clockIdx.push(m); inputs.push(...stillImageInputArgs(png, seg.duration, 1)); nInputs++; }
    }
  }
  let anullIdx = -1;
  if (!seg.src || !hasAudio) { anullIdx = nInputs; inputs.push("-f", "lavfi", "-t", String(seg.duration), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"); nInputs++; }

  const norm = MISMATCH === "fill"
    ? "scale=" + W + ":" + H + ":force_original_aspect_ratio=increase,crop=" + W + ":" + H + ",setsar=1"
    : MISMATCH === "stretch" ? "scale=" + W + ":" + H + ",setsar=1"
    : "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2,setsar=1";
  const chain = ["[0:v]" + norm + ",fps=" + FPS + ",settb=AVTB,setpts=PTS-STARTPTS[vbase]"];
  let cur = "vbase", step = 0;
  (seg.bugs || []).filter((b) => b && b.src).forEach((b, k) => {
    const ii = bugIdx[k];
    const bw = Math.max(8, Math.round(W * (Number(b.w) || 10) / 100));
    const op = Math.min(1, Math.max(0.05, (b.opacity == null ? 100 : Number(b.opacity)) / 100)).toFixed(2);
    const from = Math.max(0, Number(b.from) || 0), to = b.to == null ? seg.duration : Math.min(seg.duration, Number(b.to));
    chain.push("[" + ii + ":v]scale=" + bw + ":-1:flags=lanczos,format=rgba,colorchannelmixer=aa=" + op + "[bug" + ii + "]");
    const nxt = "v" + (++step);
    chain.push("[" + cur + "][bug" + ii + "]overlay=x='(main_w*" + (Number(b.x) || 0) / 100 + ")':y='(main_h*" + (Number(b.y) || 0) / 100 + ")':enable='between(t," + from + "," + to + ")'[" + nxt + "]");
    cur = nxt;
  });
  for (const m of clockIdx) {
    const ck = manifest.clock || {};
    const nxt = "v" + (++step);
    const clabel = "clock" + m._input;
    chain.push("[" + m._input + ":v]fps=" + FPS + ",format=rgba,settb=AVTB,setpts=PTS-STARTPTS[" + clabel + "]");
    chain.push("[" + cur + "][" + clabel + "]overlay=x='(main_w*" + (Number(ck.xPct) || 2) / 100 + ")':y='(main_h*" + (Number(ck.yPct) || 4) / 100 + ")':enable='between(t," + m.from.toFixed(2) + "," + m.to.toFixed(2) + ")'[" + nxt + "]");
    cur = nxt;
  }
  if (manifest.ticker && FONT && String(manifest.ticker.text || "").trim()) {
    const tk = manifest.ticker;
    const tfile = path.join(workDir, "ticker-" + seg._index + ".txt");
    if (!DRY) { fs.mkdirSync(workDir, { recursive: true }); fs.writeFileSync(tfile, String(tk.text).replace(/\s*\n\s*/g, " ")); }
    const fsPx = Math.max(10, Math.round(Number(tk.fontSize) || H * 0.04));
    const speed = Math.max(10, Number(tk.speedPxPerSec) || Math.round(W * 0.22));
    const y = String(tk.position || "bottom").toLowerCase().startsWith("top") ? "12" : "H-text_h-12";
    const nxt = "v" + (++step);
    chain.push("[" + cur + "]drawtext=textfile='" + escFilterPath(tfile) + "':fontfile='" + escFilterPath(FONT) + "':fontsize=" + fsPx + ":fontcolor=" + escDrawText(tk.color || "white") + ":box=1:boxcolor=black@0.55:boxborderw=10:x='W-mod(t*" + speed + "\\,W+text_w)':y='" + y + "'[" + nxt + "]");
    cur = nxt;
  }
  chain.push("[" + cur + "]format=yuv420p[vout]");
  if (anullIdx >= 0) chain.push("[" + anullIdx + ":a]aresample=async=1000:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:" + seg.duration + ",asetpts=PTS-STARTPTS[aout]");
  else chain.push("[0:a]aresample=async=1000:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:" + seg.duration + ",asetpts=PTS-STARTPTS[aout]");

  if (streamDir) {
    const gop = Math.max(1, Math.round(FPS * SEG_SEC));
    const vbNum = (parseFloat(VBIT) || 2500) * (/m/i.test(VBIT) ? 1000 : 1);
    return ["-y", ...inputs, "-filter_complex", chain.join(";"), "-map", "[vout]", "-map", "[aout]",
      "-c:v", "libx264", "-preset", PRESET, "-b:v", String(VBIT), "-maxrate", String(VBIT), "-bufsize", Math.round(vbNum * 2) + "k",
      "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", ABIT, "-ar", "48000", "-ac", "2", "-t", String(seg.duration),
      "-f", "hls", "-hls_time", String(SEG_SEC), "-hls_playlist_type", "event",
      "-hls_segment_filename", path.join(streamDir, "%05d.ts"), path.join(streamDir, "prog.m3u8")];
  }
  return ["-y", ...inputs, "-filter_complex", chain.join(";"), "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2", "-t", String(seg.duration), intermediate];
}

function run(cmd, cmdArgs, label) {
  return new Promise((resolve, reject) => {
    console.log("• " + label);
    if (DRY) { console.log("  " + cmd + " " + cmdArgs.join(" ")); return resolve(0); }
    const p = spawn(cmd, cmdArgs, { stdio: ["ignore", "inherit", "inherit"] });
    p.on("error", (e) => reject(new Error(cmd + " failed to start (" + e.message + ") — is ffmpeg installed and on PATH?")));
    p.on("close", (code) => code === 0 ? resolve(0) : reject(new Error(label + " failed with exit code " + code)));
  });
}

function liveHeaders(type) {
  const token = process.env[TOKEN_ENV] || "";
  return { "Content-Type": type, ...(token ? { "X-Upload-Token": token } : {}) };
}
async function putLive(key, body, type) {
  if (LIVE_ARCHIVE) {
    const access = process.env.IA_ACCESS_KEY || "";
    const secret = process.env.IA_SECRET_KEY || "";
    if (!access || !secret) throw new Error("IA_ACCESS_KEY/IA_SECRET_KEY not set");
    const file = String(key).split("/").pop();
    // IA S3-like API: PUT straight to s3.us.archive.org/<item>/<file> with
    // "Authorization: LOW <access>:<secret>". (archive.org/upload/... 307s
    // to a storage node and fetch strips Authorization on redirect.)
    const res = await fetch("https://s3.us.archive.org/" + LIVE_ID + "/" + file, {
      method: "PUT",
      headers: {
        "Authorization": "LOW " + access + ":" + secret,
        "Content-Type": type,
        "x-archive-auto-make-bucket": "1",
        "x-archive-queue-derive": "0",
        "x-archive-meta01-collection": "opensource",
        "x-archive-meta02-mediatype": "video",
        "x-archive-meta03-title": "Canal Creator HLS " + LIVE_ID,
      },
      body,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error("PUT s3.us.archive.org/" + LIVE_ID + "/" + file + " HTTP " + res.status + " " + txt.slice(0, 200));
      err.status = res.status;
      const ra = parseInt(res.headers.get("retry-after") || "", 10);
      if (isFinite(ra)) err.retryAfter = ra;
      throw err;
    }
    return res;
  }
  const res = await fetch(LIVE + "/hls/" + key, { method: "PUT", headers: liveHeaders(type), body });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    const err = new Error("PUT /hls/" + key + " HTTP " + res.status + " " + txt.slice(0, 200));
    err.status = res.status;
    const ra = parseInt(res.headers.get("retry-after") || "", 10);
    if (isFinite(ra)) err.retryAfter = ra;
    throw err;
  }
  return res;
}
async function putLiveRetry(key, body, type, tries = 12) {
  // IA intermittently 429/503s under parallel load; a few seconds of retries
  // was enough to kill a whole channel leg at segment-end flush. Back off
  // exponentially (honouring Retry-After) for up to ~4 min per file instead —
  // encoding continues meanwhile, the pump catches up when IA recovers.
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try { return await putLive(key, body, type); }
    catch (e) {
      lastErr = e;
      if (i < tries - 1) {
        let wait = Math.min(30000, 1000 * Math.pow(2, i)) + Math.floor(Math.random() * 500);
        if (e && isFinite(e.retryAfter)) wait = Math.min(60000, Math.max(wait, e.retryAfter * 1000));
        if (i >= 1) warn("live upload retrying " + key + " (attempt " + (i + 1) + "/" + tries + ", HTTP " + ((e && e.status) || "?") + ") — " + ((e && e.message) || e));
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  throw lastErr;
}
function buildLivePlaylist(final) {
  const target = Math.max(1, Math.ceil(Math.max(SEG_SEC, ...liveEntries.map((e) => e.duration || 0))));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:" + target, "#EXT-X-MEDIA-SEQUENCE:0"];
  if (!final) lines.push("#EXT-X-PLAYLIST-TYPE:EVENT");
  let cum = 0;
  for (const e of liveEntries) {
    if (e.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
    lines.push("#EXT-X-PROGRAM-DATE-TIME:" + new Date(startAt + cum * 1000).toISOString());
    cum += e.duration || SEG_SEC;
    lines.push("#EXTINF:" + Number(e.duration || SEG_SEC).toFixed(3) + ",");
    lines.push(e.name);
  }
  if (final) lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}
async function verifyLiveWorker() {
  if (liveVerifyBusy) return;
  liveVerifyBusy = true;
  try {
    while (liveVerifyWant) {
      const want = liveVerifyWant;
      const t0 = Date.now();
      let seen = false;
      while (Date.now() - t0 < 180000) {
        try {
          const r = await fetch(LIVE_URL + "?cb=" + Date.now(), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
          if (r.ok && (await r.text()).includes(want)) { seen = true; break; }
        } catch (e) { /* keep polling */ }
        if (liveVerifyWant !== want) break;
        await new Promise((res) => setTimeout(res, 6000));
      }
      const lag = Math.round((Date.now() - t0) / 1000);
      if (seen && lag >= 20) console.log("  note: players can now see " + want + " (IA took ~" + lag + "s to serve the playlist update)");
      if (!seen && liveVerifyWant === want) {
        console.log("  WARNING: playlist update " + want + " still not served by IA after 180s — players will lag behind the stream");
        liveVerifyWant = "";
      }
      if (liveVerifyWant === want) liveVerifyWant = "";
    }
  } finally { liveVerifyBusy = false; }
}
function noteLiveVisible(name) {
  if (!LIVE_ARCHIVE || !name) return;
  liveVerifyWant = name;
  void verifyLiveWorker();
}
async function discoverLiveDirect() {
  // archive.org/download/... lags (CDN + staging->server sync); the item's own
  // server (metadata d1+dir) serves the files as soon as they land there, and
  // download.php reads from that same server. Both hosts are probed
  // independently; the announce fires only when a PLAYLIST fetched from a host
  // contains the target chunk, and that host's URL becomes the announced
  // player URL (segments stay relative). Metadata/chunk probes are diagnostic
  // only — announcing on them alone sent VLC to URLs IA still 403/404'd.
  // Also refreshes liveMetaFiles (metadata API file list) as a diagnostic.
  const throttleMs = liveDirectUrl ? 60000 : 15000;
  if (!LIVE_ARCHIVE || Date.now() - liveDirectTriedAt < throttleMs) return;
  liveDirectTriedAt = Date.now();
  try {
    const r = await fetch("https://archive.org/metadata/" + encodeURIComponent(LIVE_ID), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
    if (!r.ok) return;
    const md = await r.json();
    if (!md) return;
    if (Array.isArray(md.files)) liveMetaFiles = md.files.map((f) => f && f.name).filter(Boolean);
    if (md.d1 && md.dir && !liveDirectUrl) {
      liveDirectBase = "https://" + md.d1 + md.dir;
      liveDirectUrl = liveDirectBase + "/index.m3u8";
      console.log("  live announce: direct item server " + liveDirectUrl);
    }
  } catch (e) { /* retry next round */ }
}
async function announceLiveReady() {
  // Point Firebase (watch page + the logged URL for VLC) at the stream only
  // once players can actually fetch a playlist containing a segment. Players
  // that connect before the first chunk exists fail permanently instead of
  // polling, so announcing early breaks live joining.
  if (liveAnnounced || !ANNOUNCE_FIREBASE || !ANNOUNCE_CHANNEL || !LIVE_URL) return;
  liveAnnounced = true;
  const name = liveEntries.length ? liveEntries[liveEntries.length - 1].name : "";
  const t0 = Date.now();
  let seen = false, seenVia = "", lastProgress = 0, round = 0, chunkAgree = 0;
  let pDl = "?", pPl = "?", pChunk = "?", pMeta = "?";
  console.log("live announce: polling player URL until first chunk is served" + (name ? " (" + name + ")" : ""));
  while (Date.now() - t0 < 600000) {
    round++;
    try {
      const r = await fetch(LIVE_URL + "?cb=" + Date.now(), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
      if (!r.ok) pDl = "HTTP " + r.status;
      else {
        const t = await r.text();
        pDl = (t.match(/\.ts\b/g) || []).length + " chunk(s)";
        if (!name || t.includes(name)) { seen = true; seenVia = "archive.org/download playlist"; break; }
      }
    } catch (e) { pDl = "err " + e.message; }
    if (LIVE_ARCHIVE && name) {
      await discoverLiveDirect();
      pMeta = liveMetaFiles.includes(name) ? "has " + name : liveMetaFiles.length + " file(s), no " + name;
      if (liveDirectUrl) {
        try {
          const r2 = await fetch(liveDirectUrl + "?cb=" + Date.now(), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
          if (!r2.ok) pPl = "HTTP " + r2.status;
          else {
            const t2 = await r2.text();
            pPl = (t2.match(/\.ts\b/g) || []).length + " chunk(s)";
            if (t2.includes(name)) {
              seen = true; seenVia = "direct item server playlist";
              break;
            }
          }
        } catch (e) { pPl = "err " + e.message; }
        if (round % 3 === 1 && liveDirectBase) { // chunk probes every ~15s (Range may be ignored)
          let directOk = false;
          try {
            const r3 = await fetch(liveDirectBase + "/" + name, { headers: { "User-Agent": "CanalCreator-HLS/1.0", Range: "bytes=0-0" } });
            directOk = r3.ok || r3.status === 206;
            pChunk = "direct HTTP " + r3.status;
          } catch (e) { pChunk = "direct err " + e.message; }
          try {
            const r4 = await fetch("https://archive.org/download/" + LIVE_ID + "/" + name, { headers: { "User-Agent": "CanalCreator-HLS/1.0", Range: "bytes=0-0" } });
            pChunk += " / download HTTP " + r4.status;
          } catch (e) { pChunk += " / download err " + e.message; }
          // Fallback signal: IA throttles playlist fetches from runner IPs
          // (403s, observed minutes into polling) while chunk files serve
          // fine. If the chunk file is on the item server AND IA metadata
          // lists it, in two consecutive probes, announce the download URL —
          // players on residential IPs are not throttled the same way.
          // (A fetched playlist containing the chunk is still preferred and
          // checked every round above.)
          if (directOk && liveMetaFiles.includes(name)) chunkAgree++;
          else chunkAgree = 0;
          if (chunkAgree >= 2) { seen = true; seenVia = "chunk file + metadata (playlist probes throttled)"; break; }
        }
      }
    }
    const elapsed = Date.now() - t0;
    if (elapsed - lastProgress >= 60000) {
      lastProgress = elapsed;
      console.log("  live announce: still waiting for " + (name || "(playlist)") + " (" + Math.round(elapsed / 1000) + "s) [download playlist: " + pDl + "; direct playlist: " + pPl + "; chunk: " + pChunk + "; metadata: " + pMeta + "]");
    }
    // Back off hard when IA is throttling playlist fetches (403/429/503):
    // hammering every few seconds only extends the throttle.
    const throttled = /^HTTP (403|429|503)/.test(pDl) && /^HTTP (403|429|503)/.test(pPl);
    await new Promise((res) => setTimeout(res, throttled ? 15000 : 5000));
  }
  const waited = Math.round((Date.now() - t0) / 1000);
  if (!seen) console.log("  WARNING: first chunk " + (name || "") + " still not visible at the player URL after " + waited + "s — announcing anyway (IA serving lag; the workflow point job re-PATCHes at the end)");
  try {
    const pr = await fetch(ANNOUNCE_FIREBASE + "/channels/" + encodeURIComponent(ANNOUNCE_CHANNEL) + "/hls.json", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: LIVE_URL, startAt, expiresAt }),
    });
    console.log((seen ? "live ready in players: " : "live announce (chunk not yet visible): ") + LIVE_URL + " (Firebase hls HTTP " + pr.status + " after " + waited + "s" + (seenVia ? ", chunk visible via " + seenVia : "") + ")");
  } catch (e) {
    console.log("live announce PATCH failed (" + e.message + ") — streaming anyway: " + LIVE_URL);
  }
}
async function publishLivePlaylist(final) {
  await putLiveRetry(LIVE_PREFIX + "/index.m3u8", buildLivePlaylist(final), "application/vnd.apple.mpegurl");
  if (!final && liveEntries.length) {
    if (LIVE_ARCHIVE) void discoverLiveDirect(); // discover direct host early for probing
    noteLiveVisible(liveEntries[liveEntries.length - 1].name);
    if (liveEntries.length >= LIVE_BUFFER_CHUNKS) void announceLiveReady();
  }
}
function logAnnounceArmed() {
  if (ANNOUNCE_FIREBASE && ANNOUNCE_CHANNEL) {
    console.log("live announce armed: will PATCH Firebase once ~" + LIVE_BUFFER_CHUNKS + " chunks are verifiably being served (watch for the 'live ready in players:' line, then open VLC/watch)");
  } else {
    console.log("live announce NOT armed (renderer was not given --firebase/--channel-id): no 'live ready' line will print from this leg — your repo-root render-all-channels.mjs is an older version; replace it with the latest attached one (the workflow point job still PATCHes Firebase when the leg finishes)");
  }
}
async function checkLiveBase() {
  if (LIVE_ARCHIVE) {
    if (DRY) return;
    if (!process.env.IA_ACCESS_KEY || !process.env.IA_SECRET_KEY) {
      fail("Set IA_ACCESS_KEY and IA_SECRET_KEY env vars (GitHub secrets) for --live-archive");
    }
    console.log("live archive: " + LIVE_URL);
    logAnnounceArmed();
    return;
  }
  if (!LIVE || DRY) return;
  let res;
  try { res = await fetch(LIVE + "/"); }
  catch (e) { fail("cannot reach live upload base " + LIVE + " (" + e.message + ") — check --live-upload / HLS_WORKER_URL"); }
  if (!res.ok) fail("live upload base " + LIVE + " answered HTTP " + res.status);
  console.log("live upload: " + LIVE_URL);
  logAnnounceArmed();
}
function parseProgPlaylist(file) {
  const out = [];
  let pending = null;
  for (const line of String(fs.readFileSync(file, "utf8")).split("\n")) {
    const t = line.trim();
    const m = t.match(/^#EXTINF:([\d.]+)/);
    if (m) pending = Number(m[1]);
    else if (t && !t.startsWith("#") && /\.ts$/i.test(t)) { out.push({ name: path.basename(t), duration: pending || SEG_SEC }); pending = null; }
  }
  return out;
}
async function runStreamingSegment(seg) {
  const label = "segment " + seg._index + ": " + (seg.title || seg.src || "slate") + " (live)";
  const tmpDir = path.join(workDir, "stream-" + seg._index);
  const args = buildSegmentArgs(seg, null, tmpDir);
  console.log("• " + label);
  if (DRY) { console.log("  ffmpeg " + args.join(" ")); return; }
  fs.mkdirSync(tmpDir, { recursive: true });
  const segItems = []; // queued chunks of this segment, in encode order
  let enqueued = 0, lastWarn = 0;
  const listChunks = () => {
    try {
      return fs.readdirSync(tmpDir).filter((n) => /^\d+\.ts$/i.test(n))
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).map((n) => path.join(tmpDir, n));
    } catch (e) { return []; }
  };
  const enqueueOne = (local, k) => {
    const item = { local, duration: SEG_SEC, discontinuity: k === 0 && seg._index > 0 };
    segItems.push(item);
    enqueueLiveUpload(item);
    enqueued++;
  };
  const pump = () => { // enqueue closed chunks only; uploads drain in background
    try {
      const files = listChunks();
      const complete = Math.max(0, files.length - 1);
      while (enqueued < complete) enqueueOne(files[enqueued], enqueued);
    } catch (e) {
      const now = Date.now();
      if (now - lastWarn > 15000) { warn("live enqueue retrying (" + e.message + ")"); lastWarn = now; }
    }
  };
  await new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "inherit", "inherit"] });
    const timer = setInterval(pump, 700);
    p.on("error", (e) => { clearInterval(timer); reject(new Error("ffmpeg failed to start (" + e.message + ")")); });
    p.on("close", (code) => {
      clearInterval(timer);
      if (code !== 0) return reject(new Error(label + " failed with exit code " + code));
      try {
        const files = listChunks();
        while (enqueued < files.length) enqueueOne(files[enqueued], enqueued);
        const prog = parseProgPlaylist(path.join(tmpDir, "prog.m3u8"));
        prog.forEach((pe, k) => {
          const item = segItems[k];
          if (item) { item.duration = pe.duration; if (item.entry) item.entry.duration = pe.duration; }
        });
        // Do NOT wait for uploads here: the next segment starts encoding now
        // while the background queue drains. Temp files are removed once
        // this segment's uploads have drained past this point in the chain.
        liveUploadChain.then(() => { if (!KEEP_WORK) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} } });
        resolve(0);
      } catch (e) { reject(e); }
    });
  });
}

async function uploadAll(out) {
  const base = String(UPLOAD).replace(/\/+$/, "");
  const token = process.env[TOKEN_ENV] || "";
  const stampUp = opt("--window-stamp", new Date(startAt).toISOString().slice(0, 10).replace(/-/g, "") + "-" + String(Math.floor(startAt / 1000) % 100000));
  const prefix = channelSlug + "/" + stampUp;
  const items = [];
  const playlist = fs.readFileSync(path.join(out, "index.m3u8"), "utf8");
  const segNames = playlist.split("\n").map((l) => l.trim()).filter((l) => /\.ts$/i.test(l));
  for (const n of segNames) items.push({ name: n, file: path.join(out, n), type: "video/mp2t" });
  items.push({ name: "index.m3u8", file: path.join(out, "index.m3u8"), type: "application/vnd.apple.mpegurl" }); // playlist last = atomic switch
  const keys = [];
  for (const it of items) {
    const key = prefix + "/" + it.name;
    const res = await fetch(base + "/hls/" + key, { method: "PUT", headers: { "Content-Type": it.type, ...(token ? { "X-Upload-Token": token } : {}) }, body: fs.readFileSync(it.file) });
    if (!res.ok) fail("upload failed for " + key + ": HTTP " + res.status + " " + (await res.text().catch(() => "")).slice(0, 200));
    keys.push(key);
    console.log("  uploaded " + key);
  }
  // prune the previous window this script uploaded (state file lives in outDir)
  const stateFile = path.resolve(opt("--state-file", path.join(out, ".cast-hls-state.json")));
  let prev = [];
  try { prev = (JSON.parse(fs.readFileSync(stateFile, "utf8")).keys || []); } catch (e) {}
  if (prev.length && !flag("--keep")) {
    for (const k of prev.filter((k) => !keys.includes(k))) {
      try { await fetch(base + "/hls/" + k, { method: "DELETE", headers: token ? { "X-Upload-Token": token } : {} }); console.log("  pruned " + k); } catch (e) {}
    }
  }
  try { fs.writeFileSync(stateFile, JSON.stringify({ keys, at: new Date().toISOString() }, null, 2)); } catch (e) {}
  return { url: base + "/hls/" + prefix + "/index.m3u8", keys };
}

(async () => {
  console.log("Canal Creator HLS renderer");
  console.log("window: " + new Date(startAt).toISOString() + " → " + new Date(expiresAt).toISOString() + " (" + totalDur + "s, " + segs.length + " segments, " + W + "x" + H + "@" + FPS + ")");
  for (const s of segs) console.log("  " + s.airStartISO.slice(11, 19) + "  " + String(s.duration).padStart(6) + "s  " + (s.title || s.src || "slate") + (s._gap ? "  [gap slate]" : "") + (!s.src && !s._gap ? "  [slate]" : ""));

  const intermediates = [];
  if (!DRY) { fs.mkdirSync(workDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true }); }
  await materializeRemoteImages();
  await checkLiveBase();
  if (LIVE || LIVE_ARCHIVE) {
    // Publish a valid (still empty) EVENT playlist immediately so the announced
    // URL serves a live playlist from the start — players that connect early
    // poll it instead of failing on a 404 and giving up.
    if (!DRY) await publishLivePlaylist(false);
    for (const s of segs) await runStreamingSegment(s);
    if (!DRY) {
      await liveUploadChain; // drain background uploads before final publish
      if (liveUploadError) fail("live upload failed: " + (liveUploadError.message || liveUploadError));
      await publishLivePlaylist(true);
      fs.writeFileSync(path.join(outDir, "index.m3u8"), buildLivePlaylist(true));
      fs.writeFileSync(path.join(outDir, "window.json"), JSON.stringify({
        title: manifest.title || "", startAt, expiresAt, durationSeconds: totalDur,
        generatedAt: Date.now(), width: W, height: H, live: true, url: LIVE_URL,
        segments: segs.map((s) => ({ title: s.title || "", at: s.airStartISO, duration: s.duration })),
      }, null, 2));
      if (!KEEP_WORK) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {} }
    }
    console.log("\ndone (live). Playlist: " + LIVE_URL);
    return;
  }
  for (const s of segs) {
    const inter = path.join(workDir, "seg-" + String(s._index).padStart(3, "0") + ".mp4");
    intermediates.push(inter);
    await run("ffmpeg", buildSegmentArgs(s, inter), "segment " + s._index + ": " + (s.title || s.src || "slate"));
  }
  const listFile = path.join(workDir, "concat.txt");
  if (!DRY) fs.writeFileSync(listFile, intermediates.map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join("\n") + "\n");
  const gop = Math.max(1, Math.round(FPS * SEG_SEC));
  const vbNum = (parseFloat(VBIT) || 2500) * (/m/i.test(VBIT) ? 1000 : 1);
  const finalArgs = ["-y", "-f", "concat", "-safe", "0", "-i", listFile,
    "-c:v", "libx264", "-preset", PRESET, "-b:v", VBIT, "-maxrate", VBIT, "-bufsize", Math.round(vbNum * 2) + "k",
    "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", ABIT, "-ar", "48000", "-ac", "2",
    "-f", "hls", "-hls_time", String(SEG_SEC), "-hls_playlist_type", "vod", "-hls_flags", "independent_segments",
    "-hls_segment_filename", path.join(outDir, "%05d.ts"), path.join(outDir, "index.m3u8")];
  await run("ffmpeg", finalArgs, "concat + HLS mux");

  if (!DRY) {
    // inject EXT-X-PROGRAM-DATE-TIME so IPTV apps / players can place the window in time
    const plPath = path.join(outDir, "index.m3u8");
    const lines = fs.readFileSync(plPath, "utf8").split("\n");
    const outLines = []; let cum = 0, pending = null;
    for (const l of lines) {
      const m = l.match(/^#EXTINF:([\d.]+)/);
      if (m) pending = parseFloat(m[1]);
      if (l && !l.startsWith("#") && /\.ts$/i.test(l.trim())) {
        outLines.push("#EXT-X-PROGRAM-DATE-TIME:" + new Date(startAt + cum * 1000).toISOString());
        cum += pending || SEG_SEC; pending = null;
      }
      outLines.push(l);
    }
    fs.writeFileSync(plPath, outLines.join("\n"));
    const windowInfo = {
      title: manifest.title || "", startAt, expiresAt, durationSeconds: totalDur,
      generatedAt: Date.now(), width: W, height: H,
      segments: segs.map((s) => ({ title: s.title || "", at: s.airStartISO, duration: s.duration })),
    };
    fs.writeFileSync(path.join(outDir, "window.json"), JSON.stringify(windowInfo, null, 2));
    if (!KEEP_WORK) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {} }
  }

  let uploaded = null;
  if (UPLOAD && !DRY) { console.log("uploading to " + UPLOAD + " …"); uploaded = await uploadAll(outDir); }
  const result = { hls: { url: uploaded ? uploaded.url : path.join(outDir, "index.m3u8"), startAt, expiresAt } };
  console.log("\ndone. Paste this into the studio's HLS settings (Channel tab):");
  console.log(JSON.stringify(result, null, 2));
  if (!uploaded) console.log("note: not uploaded — host the files in " + path.join(outDir, "index.m3u8") + "'s folder with the /hls/ routes (see README) or re-run with --upload.");
})().catch((e) => fail(e.message || String(e)));
#!/usr/bin/env node
// render-channel-hls.mjs — pre-render a Canal Creator schedule window into a
// single burned-in HLS playlist. No 24/7 server: you (or a scheduled job) run
// this in bursts, ahead of air time, and viewers just play the .m3u8.
//
//   node render-channel-hls.mjs manifest.json [--out DIR] [--dry-run]
//       [--upload https://your-worker.workers.dev --channel my-channel]
//       [--token-env UPLOAD_TOKEN] [--keep-work]
//
// Requires ffmpeg + ffprobe on PATH (https://ffmpeg.org/download.html).
// Sources must be direct files/URLs you have the rights to — YouTube/Vimeo
// embeds cannot be captured or re-encoded, so list those as slates or leave
// them to the normal watch-page player (HLS off / after the window expires).
//
// Manifest highlights (see manifest.example.json):
//   startAt      ISO datetime the window starts airing
//   width/height/fps/videoBitrate/audioBitrate/preset/segmentSeconds
//   ticker       {text, speedPxPerSec, fontSize, color, position} or null
//   clock        {enabled, timezone, format "HH:MM"|"HH:MM:SS", xPct, yPct,
//                 fontSize, color} or null (burned from per-minute images;
//                 with HH:MM:SS the seconds read :00 — minute-accurate)
//   segments[]   {at, duration, src, srcStart, title,
//                 bugs:[{src,x,y,w,opacity,from,to}]}  (x/y/w in % of frame;
//                 at = seconds offset, ISO absolute, or omitted = next slot;
//                 no src = colour slate; gaps between segments auto-slate)

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(["--out", "--upload", "--channel", "--token-env", "--font", "--window-stamp", "--start-at", "--state-file", "--live-upload", "--live-archive", "--firebase", "--channel-id", "--live-buffer-chunks", "--live-direct-url"]);
let manifestPath = null;
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.has(args[i])) { i++; continue; }
  if (!args[i].startsWith("--") && !manifestPath) manifestPath = args[i];
}
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt; };
const flag = (name) => args.includes(name);
const DRY = flag("--dry-run");
const KEEP_WORK = flag("--keep-work");
const UPLOAD = opt("--upload", null);
const CHANNEL = opt("--channel", "channel");
const TOKEN_ENV = opt("--token-env", "UPLOAD_TOKEN");
const FONT_OPT = opt("--font", null);
const LIVE = String(opt("--live-upload", "") || "").replace(/\/+$/, "");
const LIVE_ARCHIVE = flag("--live-archive");
const ANNOUNCE_FIREBASE = String(opt("--firebase", "") || "").replace(/\/+$/, "");
const ANNOUNCE_CHANNEL = String(opt("--channel-id", "") || "");
// Announce "ready" only once this many chunks are actually being served
// (default 20 = ~2min at 6s segments): IA serving advances in bursty sync
// batches minutes apart, so a player joining at the first chunk drains its
// buffer in one segment and freezes at the edge. Joining with ~2min of
// already-served buffer keeps playback progressing between sync batches.
const LIVE_BUFFER_CHUNKS = Math.max(1, parseInt(opt("--live-buffer-chunks", process.env.HLS_LIVE_BUFFER_CHUNKS || "20"), 10) || 20);

function fail(msg) { console.error("render-channel-hls: " + msg); process.exit(1); }
function warn(msg) { console.warn("warning: " + msg); }
if (!manifestPath) fail("usage: node render-channel-hls.mjs <manifest.json> [--out DIR] [--dry-run] [--upload URL --channel ID]");

let manifest;
try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
catch (e) { fail("could not read manifest " + manifestPath + ": " + e.message); }

const startAt = Date.parse(opt("--start-at", manifest.startAt || ""));
if (!isFinite(startAt)) fail("manifest.startAt (or --start-at) must be an ISO datetime, e.g. 2026-12-21T18:00:00Z");
const W = Math.max(160, Math.round(Number(manifest.width) || 1280));
const H = Math.max(90, Math.round(Number(manifest.height) || 720));
const FPS = Math.min(60, Math.max(1, Number(manifest.fps) || 25));
const PRESET = String(manifest.preset || "veryfast");
const VBIT = String(manifest.videoBitrate || "2500k");
const ABIT = String(manifest.audioBitrate || "128k");
const SEG_SEC = Math.max(2, Number(manifest.segmentSeconds) || 6);
const MISMATCH = ["fit", "fill", "stretch"].includes(manifest.mismatch) ? manifest.mismatch : "fit";
const stamp = new Date(startAt).toISOString().replace(/[-:T]/g, "").slice(0, 12);
const channelSlug = String(CHANNEL).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "channel";
const outDir = path.resolve(opt("--out", path.join("hls-out", channelSlug + "-" + stamp)));
const workDir = path.join(outDir, "_work");
const clockDir = path.join(workDir, "clock");
const imageDir = path.join(workDir, "images");
const BUG_LOCAL = new Map(); // remote bug URL -> downloaded local file
const LIVE_STAMP = opt("--window-stamp", new Date(startAt).toISOString().slice(0, 10).replace(/-/g, "") + "-" + String(Math.floor(startAt / 1000) % 100000));
const LIVE_PREFIX = channelSlug + "/" + LIVE_STAMP;
const LIVE_ID = channelSlug + "-" + LIVE_STAMP;
// Player-facing playlist URL. Always archive.org/download/... for IA: it is
// the proven-playable URL in VLC/hls.js, and the workflow point job PATCHes
// the same form at leg end. The direct item-server URL is used only as an
// announce PROBE (it 403s while a new item is pending sync, and has never
// been verified in VLC) — never announced. --live-direct-url /
// HLS_LIVE_DIRECT_URL is retained for removal compatibility and currently
// has no effect on the announced URL.
let LIVE_URL = LIVE_ARCHIVE
  ? "https://archive.org/download/" + LIVE_ID + "/index.m3u8"
  : LIVE ? LIVE + "/hls/" + LIVE_PREFIX + "/index.m3u8" : null;
const LIVE_DIRECT = String(opt("--live-direct-url", process.env.HLS_LIVE_DIRECT_URL || "1")).toLowerCase() !== "0";
const liveEntries = []; // {name, duration, discontinuity}
let liveNextChunk = 0;
let liveUploadChain = Promise.resolve();
let liveUploadError = null;
// Single background worker uploading queued chunks in order (chunk PUT ->
// playlist publish). Segments enqueue chunks as ffmpeg writes them and start
// encoding the next programme immediately when ffmpeg closes, instead of
// idling with the encoder stopped while the previous segment's backlog
// uploads. item = {local, duration, discontinuity, entry?}; duration may be
// corrected by the segment-close handler before/after the entry is created.
function enqueueLiveUpload(item) {
  const task = async () => {
    const name = String(liveNextChunk).padStart(5, "0") + ".ts";
    const entry = { name, duration: item.duration || SEG_SEC, discontinuity: !!item.discontinuity };
    await putLiveRetry(LIVE_PREFIX + "/" + name, fs.readFileSync(item.local), "video/mp2t");
    item.entry = entry;
    liveEntries.push(entry);
    liveNextChunk++;
    await publishLivePlaylist(false);
    console.log("  live uploaded " + name);
  };
  liveUploadChain = liveUploadChain.then(task).catch((e) => { if (!liveUploadError) liveUploadError = e; });
  return liveUploadChain;
}
let liveVerifyWant = "", liveVerifyBusy = false;
let liveAnnounced = false;
let liveDirectUrl = null, liveDirectBase = null, liveDirectTriedAt = 0; // IA item server playlist (fresher than the download CDN)
let liveMetaFiles = []; // filenames from the last IA metadata fetch (another visibility signal)

function parseAtSec(at, prevEnd) {
  if (at == null || at === "") return prevEnd;
  if (typeof at === "number" && isFinite(at)) return at;
  const s = String(at).trim();
  const hm = s.match(/^(\d+):([0-5]\d)(?::([0-5]\d(?:\.\d+)?))?$/);
  if (hm) return Number(hm[1]) * 3600 + Number(hm[2]) * 60 + Number(hm[3] || 0);
  const ms = Date.parse(s);
  if (isFinite(ms)) return (ms - startAt) / 1000;
  fail("segment.at not understood: " + JSON.stringify(at) + " (use seconds offset, HH:MM:SS offset, or ISO datetime)");
  return prevEnd;
}
function probe(src) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", src], { encoding: "utf8", timeout: 60000 });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout || "{}"); } catch (e) { return null; }
}
function findFont() {
  if (FONT_OPT) return fs.existsSync(FONT_OPT) ? FONT_OPT : null;
  if (process.env.HLS_FONT && fs.existsSync(process.env.HLS_FONT)) return process.env.HLS_FONT;
  const candidates = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:\\Windows\\Fonts\\arialbd.ttf",
    "C:\\Windows\\Fonts\\arial.ttf",
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}
const FONT = findFont();
if ((manifest.ticker || (manifest.clock && manifest.clock.enabled)) && !FONT && !DRY)
  warn("no font found for burned ticker/clock (pass --font PATH or set HLS_FONT) — those overlays will be skipped");
if ((manifest.ticker || (manifest.clock && manifest.clock.enabled)) && !FONT && DRY)
  warn("no font found (dry-run) — ticker/clock would be skipped without --font");

function fmtClock(ms, tz, withSec) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz || "UTC", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(new Date(ms));
    const g = (t) => { const p = parts.find((x) => x.type === t); return p ? p.value : "00"; };
    return g("hour") + ":" + g("minute") + (withSec ? ":" + "00" : ""); // per-minute images: seconds are :00
  } catch (e) { return "00:00"; }
}
function escFilterPath(p) { return String(p).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'"); }
function escDrawText(s) { return String(s).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/%/g, "\\%"); }

// ---- normalise + gap-fill the segment list ----
const rawSegs = Array.isArray(manifest.segments) ? manifest.segments : [];
if (!rawSegs.length) fail("manifest.segments is empty");
let cursor = 0;
const segs = [];
for (const [i, s] of rawSegs.entries()) {
  const at = parseAtSec(s.at, cursor);
  let dur = Number(s.duration) || 0;
  if (!dur && s.src) { const pr = probe(String(s.src)); dur = pr && pr.format && pr.format.duration ? Math.floor(Number(pr.format.duration)) : 0; }
  if (!(dur > 0)) fail("segment " + i + " (" + (s.title || s.src || "slate") + ") needs a positive duration");
  if (Math.abs(at - cursor) > 0.5) {
    if (at < cursor - 0.5) fail("segment " + i + " overlaps the previous one (at=" + at + "s, previous ends " + cursor + "s)");
    segs.push({ at: cursor, duration: at - cursor, src: null, title: "Off air", bugs: [], _gap: true });
  }
  segs.push({ ...s, at, duration: dur, _index: segs.length });
  cursor = at + dur;
}
const totalDur = cursor;
const expiresAt = startAt + totalDur * 1000;
for (const s of segs) { s.airStartISO = new Date(startAt + s.at * 1000).toISOString(); s.airEndISO = new Date(startAt + (s.at + s.duration) * 1000).toISOString(); }

function clockMinutesFor(seg) {
  const ck = manifest.clock;
  if (!ck || !ck.enabled || !FONT) return [];
  const airStart = startAt + seg.at * 1000, airEnd = airStart + seg.duration * 1000;
  const withSec = String(ck.format || "HH:MM").includes("SS");
  const out = [];
  let t = Math.floor(airStart / 60000) * 60000;
  for (; t < airEnd; t += 60000) {
    const from = Math.max(0, (t - airStart) / 1000);
    const to = Math.min(seg.duration, (t + 60000 - airStart) / 1000);
    if (to > from) out.push({ label: fmtClock(t, ck.timezone || manifest.timezone, withSec), from, to });
  }
  return out.length > 240 ? null : out; // null = too many minutes for one segment; caller warns
}

function ensureClockPng(label, fontSize, color) {
  const wpx = Math.max(80, Math.ceil(label.length * fontSize * 0.66) + 20);
  const hpx = Math.ceil(fontSize * 1.7);
  const name = "clock_" + label.replace(/[^0-9]+/g, "") + "_" + fontSize + ".png";
  const file = path.join(clockDir, name);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(clockDir, { recursive: true });
    const vf = "drawtext=fontfile='" + escFilterPath(FONT) + "':text='" + escDrawText(label) + "':fontsize=" + fontSize + ":fontcolor=" + escDrawText(color || "white") + ":x=10:y=(h-text_h)/2,format=rgba";
    const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black@0.0:s=" + wpx + "x" + hpx, "-vf", vf, "-frames:v", "1", file], { encoding: "utf8", timeout: 60000 });
    if (r.status !== 0) { warn("clock image failed for " + label + ": " + String(r.stderr || "").slice(0, 300)); return null; }
  }
  return file;
}

async function materializeRemoteImages() {
  if (DRY) return;
  const urls = new Set();
  for (const s of segs) for (const b of s.bugs || []) {
    if (b && b.src && /^https?:\/\//i.test(String(b.src))) urls.add(String(b.src));
  }
  let i = 0;
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const type = String(res.headers.get("content-type") || "").toLowerCase();
      let ext = (String(url).split(/[?#]/)[0].match(/\.(png|jpe?g|gif|webp|bmp|avif)$/i) || [])[1] || "";
      if (!ext) ext = type.includes("png") ? "png" : type.includes("jpeg") || type.includes("jpg") ? "jpg" : type.includes("gif") ? "gif" : type.includes("webp") ? "webp" : "png";
      fs.mkdirSync(imageDir, { recursive: true });
      const file = path.join(imageDir, "bug-" + i++ + "." + ext.toLowerCase());
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      BUG_LOCAL.set(url, file);
      console.log("downloaded bug image: " + url + " -> " + path.basename(file));
    } catch (e) {
      warn("could not download bug image " + url + " (" + e.message + "); using remote URL");
    }
  }
}

function stillImageInputArgs(src, duration, framerate = FPS) {
  const clean = String(src).split(/[?#]/)[0].toLowerCase();
  // Animated image formats already carry multiple frames, so use generic
  // stream looping. Still images (including extensionless CDN URLs, which
  // FFmpeg otherwise probes as a one-frame png/jpeg demuxer that rejects
  // "-loop") must be forced through image2, whose loop option repeats them.
  if (/\.(gif|webp)$/.test(clean)) return ["-stream_loop", "-1", "-t", String(duration), "-i", String(src)];
  return ["-f", "image2", "-loop", "1", "-framerate", String(framerate), "-t", String(duration), "-i", String(src)];
}

function buildSegmentArgs(seg, intermediate, streamDir = null) {
  const inputs = [];
  let nInputs = 0;
  let hasAudio = false;
  if (seg.src) {
    const p = probe(String(seg.src));
    hasAudio = !!(p && Array.isArray(p.streams) && p.streams.some((st) => st.codec_type === "audio"));
    if (!p) warn("could not probe " + seg.src + " (assuming it has audio; ffmpeg will say if not)");
    inputs.push(...(seg.loop ? ["-stream_loop", "-1"] : []), ...(seg.srcStart ? ["-ss", String(seg.srcStart)] : []), "-t", String(seg.duration), "-i", String(seg.src)); nInputs++;
  } else {
    const col = String(seg.color || "#000000").replace("#", "0x");
    inputs.push("-f", "lavfi", "-i", "color=c=" + col + ":s=" + W + "x" + H + ":r=" + FPS + ":d=" + seg.duration); nInputs++;
  }
  const bugIdx = [];
  (seg.bugs || []).forEach((b) => { if (b && b.src) { bugIdx.push(nInputs); inputs.push(...stillImageInputArgs(BUG_LOCAL.get(String(b.src)) || b.src, seg.duration)); nInputs++; } });
  const clockMins = clockMinutesFor(seg);
  if (clockMins === null) warn("segment " + seg._index + ": clock skipped (too many minutes in one segment)");
  const clockIdx = [];
  if (clockMins && clockMins.length) {
    const fsPx = Math.max(10, Math.round(Number((manifest.clock || {}).fontSize) || H * 0.045));
    for (const m of clockMins) {
      const png = ensureClockPng(m.label, fsPx, (manifest.clock || {}).color);
      if (png) { m._input = nInputs; clockIdx.push(m); inputs.push(...stillImageInputArgs(png, seg.duration, 1)); nInputs++; }
    }
  }
  let anullIdx = -1;
  if (!seg.src || !hasAudio) { anullIdx = nInputs; inputs.push("-f", "lavfi", "-t", String(seg.duration), "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"); nInputs++; }

  const norm = MISMATCH === "fill"
    ? "scale=" + W + ":" + H + ":force_original_aspect_ratio=increase,crop=" + W + ":" + H + ",setsar=1"
    : MISMATCH === "stretch" ? "scale=" + W + ":" + H + ",setsar=1"
    : "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2,setsar=1";
  const chain = ["[0:v]" + norm + ",fps=" + FPS + ",settb=AVTB,setpts=PTS-STARTPTS[vbase]"];
  let cur = "vbase", step = 0;
  (seg.bugs || []).filter((b) => b && b.src).forEach((b, k) => {
    const ii = bugIdx[k];
    const bw = Math.max(8, Math.round(W * (Number(b.w) || 10) / 100));
    const op = Math.min(1, Math.max(0.05, (b.opacity == null ? 100 : Number(b.opacity)) / 100)).toFixed(2);
    const from = Math.max(0, Number(b.from) || 0), to = b.to == null ? seg.duration : Math.min(seg.duration, Number(b.to));
    chain.push("[" + ii + ":v]scale=" + bw + ":-1:flags=lanczos,format=rgba,colorchannelmixer=aa=" + op + "[bug" + ii + "]");
    const nxt = "v" + (++step);
    chain.push("[" + cur + "][bug" + ii + "]overlay=x='(main_w*" + (Number(b.x) || 0) / 100 + ")':y='(main_h*" + (Number(b.y) || 0) / 100 + ")':enable='between(t," + from + "," + to + ")'[" + nxt + "]");
    cur = nxt;
  });
  for (const m of clockIdx) {
    const ck = manifest.clock || {};
    const nxt = "v" + (++step);
    const clabel = "clock" + m._input;
    chain.push("[" + m._input + ":v]fps=" + FPS + ",format=rgba,settb=AVTB,setpts=PTS-STARTPTS[" + clabel + "]");
    chain.push("[" + cur + "][" + clabel + "]overlay=x='(main_w*" + (Number(ck.xPct) || 2) / 100 + ")':y='(main_h*" + (Number(ck.yPct) || 4) / 100 + ")':enable='between(t," + m.from.toFixed(2) + "," + m.to.toFixed(2) + ")'[" + nxt + "]");
    cur = nxt;
  }
  if (manifest.ticker && FONT && String(manifest.ticker.text || "").trim()) {
    const tk = manifest.ticker;
    const tfile = path.join(workDir, "ticker-" + seg._index + ".txt");
    if (!DRY) { fs.mkdirSync(workDir, { recursive: true }); fs.writeFileSync(tfile, String(tk.text).replace(/\s*\n\s*/g, " ")); }
    const fsPx = Math.max(10, Math.round(Number(tk.fontSize) || H * 0.04));
    const speed = Math.max(10, Number(tk.speedPxPerSec) || Math.round(W * 0.22));
    const y = String(tk.position || "bottom").toLowerCase().startsWith("top") ? "12" : "H-text_h-12";
    const nxt = "v" + (++step);
    chain.push("[" + cur + "]drawtext=textfile='" + escFilterPath(tfile) + "':fontfile='" + escFilterPath(FONT) + "':fontsize=" + fsPx + ":fontcolor=" + escDrawText(tk.color || "white") + ":box=1:boxcolor=black@0.55:boxborderw=10:x='W-mod(t*" + speed + "\\,W+text_w)':y='" + y + "'[" + nxt + "]");
    cur = nxt;
  }
  chain.push("[" + cur + "]format=yuv420p[vout]");
  if (anullIdx >= 0) chain.push("[" + anullIdx + ":a]aresample=async=1000:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:" + seg.duration + ",asetpts=PTS-STARTPTS[aout]");
  else chain.push("[0:a]aresample=async=1000:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:" + seg.duration + ",asetpts=PTS-STARTPTS[aout]");

  if (streamDir) {
    const gop = Math.max(1, Math.round(FPS * SEG_SEC));
    const vbNum = (parseFloat(VBIT) || 2500) * (/m/i.test(VBIT) ? 1000 : 1);
    return ["-y", ...inputs, "-filter_complex", chain.join(";"), "-map", "[vout]", "-map", "[aout]",
      "-c:v", "libx264", "-preset", PRESET, "-b:v", String(VBIT), "-maxrate", String(VBIT), "-bufsize", Math.round(vbNum * 2) + "k",
      "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", ABIT, "-ar", "48000", "-ac", "2", "-t", String(seg.duration),
      "-f", "hls", "-hls_time", String(SEG_SEC), "-hls_playlist_type", "event",
      "-hls_segment_filename", path.join(streamDir, "%05d.ts"), path.join(streamDir, "prog.m3u8")];
  }
  return ["-y", ...inputs, "-filter_complex", chain.join(";"), "-map", "[vout]", "-map", "[aout]",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2", "-t", String(seg.duration), intermediate];
}

function run(cmd, cmdArgs, label) {
  return new Promise((resolve, reject) => {
    console.log("• " + label);
    if (DRY) { console.log("  " + cmd + " " + cmdArgs.join(" ")); return resolve(0); }
    const p = spawn(cmd, cmdArgs, { stdio: ["ignore", "inherit", "inherit"] });
    p.on("error", (e) => reject(new Error(cmd + " failed to start (" + e.message + ") — is ffmpeg installed and on PATH?")));
    p.on("close", (code) => code === 0 ? resolve(0) : reject(new Error(label + " failed with exit code " + code)));
  });
}

function liveHeaders(type) {
  const token = process.env[TOKEN_ENV] || "";
  return { "Content-Type": type, ...(token ? { "X-Upload-Token": token } : {}) };
}
async function putLive(key, body, type) {
  if (LIVE_ARCHIVE) {
    const access = process.env.IA_ACCESS_KEY || "";
    const secret = process.env.IA_SECRET_KEY || "";
    if (!access || !secret) throw new Error("IA_ACCESS_KEY/IA_SECRET_KEY not set");
    const file = String(key).split("/").pop();
    // IA S3-like API: PUT straight to s3.us.archive.org/<item>/<file> with
    // "Authorization: LOW <access>:<secret>". (archive.org/upload/... 307s
    // to a storage node and fetch strips Authorization on redirect.)
    const res = await fetch("https://s3.us.archive.org/" + LIVE_ID + "/" + file, {
      method: "PUT",
      headers: {
        "Authorization": "LOW " + access + ":" + secret,
        "Content-Type": type,
        "x-archive-auto-make-bucket": "1",
        "x-archive-queue-derive": "0",
        "x-archive-meta01-collection": "opensource",
        "x-archive-meta02-mediatype": "video",
        "x-archive-meta03-title": "Canal Creator HLS " + LIVE_ID,
      },
      body,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const err = new Error("PUT s3.us.archive.org/" + LIVE_ID + "/" + file + " HTTP " + res.status + " " + txt.slice(0, 200));
      err.status = res.status;
      const ra = parseInt(res.headers.get("retry-after") || "", 10);
      if (isFinite(ra)) err.retryAfter = ra;
      throw err;
    }
    return res;
  }
  const res = await fetch(LIVE + "/hls/" + key, { method: "PUT", headers: liveHeaders(type), body });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    const err = new Error("PUT /hls/" + key + " HTTP " + res.status + " " + txt.slice(0, 200));
    err.status = res.status;
    const ra = parseInt(res.headers.get("retry-after") || "", 10);
    if (isFinite(ra)) err.retryAfter = ra;
    throw err;
  }
  return res;
}
async function putLiveRetry(key, body, type, tries = 12) {
  // IA intermittently 429/503s under parallel load; a few seconds of retries
  // was enough to kill a whole channel leg at segment-end flush. Back off
  // exponentially (honouring Retry-After) for up to ~4 min per file instead —
  // encoding continues meanwhile, the pump catches up when IA recovers.
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try { return await putLive(key, body, type); }
    catch (e) {
      lastErr = e;
      if (i < tries - 1) {
        let wait = Math.min(30000, 1000 * Math.pow(2, i)) + Math.floor(Math.random() * 500);
        if (e && isFinite(e.retryAfter)) wait = Math.min(60000, Math.max(wait, e.retryAfter * 1000));
        if (i >= 1) warn("live upload retrying " + key + " (attempt " + (i + 1) + "/" + tries + ", HTTP " + ((e && e.status) || "?") + ") — " + ((e && e.message) || e));
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  throw lastErr;
}
function buildLivePlaylist(final) {
  const target = Math.max(1, Math.ceil(Math.max(SEG_SEC, ...liveEntries.map((e) => e.duration || 0))));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:" + target, "#EXT-X-MEDIA-SEQUENCE:0"];
  if (!final) lines.push("#EXT-X-PLAYLIST-TYPE:EVENT");
  let cum = 0;
  for (const e of liveEntries) {
    if (e.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
    lines.push("#EXT-X-PROGRAM-DATE-TIME:" + new Date(startAt + cum * 1000).toISOString());
    cum += e.duration || SEG_SEC;
    lines.push("#EXTINF:" + Number(e.duration || SEG_SEC).toFixed(3) + ",");
    lines.push(e.name);
  }
  if (final) lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}
async function verifyLiveWorker() {
  if (liveVerifyBusy) return;
  liveVerifyBusy = true;
  try {
    while (liveVerifyWant) {
      const want = liveVerifyWant;
      const t0 = Date.now();
      let seen = false;
      while (Date.now() - t0 < 180000) {
        try {
          const r = await fetch(LIVE_URL + "?cb=" + Date.now(), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
          if (r.ok && (await r.text()).includes(want)) { seen = true; break; }
        } catch (e) { /* keep polling */ }
        if (liveVerifyWant !== want) break;
        await new Promise((res) => setTimeout(res, 6000));
      }
      const lag = Math.round((Date.now() - t0) / 1000);
      if (seen && lag >= 20) console.log("  note: players can now see " + want + " (IA took ~" + lag + "s to serve the playlist update)");
      if (!seen && liveVerifyWant === want) {
        console.log("  WARNING: playlist update " + want + " still not served by IA after 180s — players will lag behind the stream");
        liveVerifyWant = "";
      }
      if (liveVerifyWant === want) liveVerifyWant = "";
    }
  } finally { liveVerifyBusy = false; }
}
function noteLiveVisible(name) {
  if (!LIVE_ARCHIVE || !name) return;
  liveVerifyWant = name;
  void verifyLiveWorker();
}
async function discoverLiveDirect() {
  // archive.org/download/... lags (CDN + staging->server sync); the item's own
  // server (metadata d1+dir) serves the files as soon as they land there, and
  // download.php reads from that same server. Both hosts are probed
  // independently; the announce fires only when a PLAYLIST fetched from a host
  // contains the target chunk, and that host's URL becomes the announced
  // player URL (segments stay relative). Metadata/chunk probes are diagnostic
  // only — announcing on them alone sent VLC to URLs IA still 403/404'd.
  // Also refreshes liveMetaFiles (metadata API file list) as a diagnostic.
  const throttleMs = liveDirectUrl ? 60000 : 15000;
  if (!LIVE_ARCHIVE || Date.now() - liveDirectTriedAt < throttleMs) return;
  liveDirectTriedAt = Date.now();
  try {
    const r = await fetch("https://archive.org/metadata/" + encodeURIComponent(LIVE_ID), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
    if (!r.ok) return;
    const md = await r.json();
    if (!md) return;
    if (Array.isArray(md.files)) liveMetaFiles = md.files.map((f) => f && f.name).filter(Boolean);
    if (md.d1 && md.dir && !liveDirectUrl) {
      liveDirectBase = "https://" + md.d1 + md.dir;
      liveDirectUrl = liveDirectBase + "/index.m3u8";
      console.log("  live announce: direct item server " + liveDirectUrl);
    }
  } catch (e) { /* retry next round */ }
}
async function announceLiveReady() {
  // Point Firebase (watch page + the logged URL for VLC) at the stream only
  // once players can actually fetch a playlist containing a segment. Players
  // that connect before the first chunk exists fail permanently instead of
  // polling, so announcing early breaks live joining.
  if (liveAnnounced || !ANNOUNCE_FIREBASE || !ANNOUNCE_CHANNEL || !LIVE_URL) return;
  liveAnnounced = true;
  const name = liveEntries.length ? liveEntries[liveEntries.length - 1].name : "";
  const t0 = Date.now();
  let seen = false, seenVia = "", lastProgress = 0, round = 0, chunkAgree = 0;
  let pDl = "?", pPl = "?", pChunk = "?", pMeta = "?";
  console.log("live announce: polling player URL until first chunk is served" + (name ? " (" + name + ")" : ""));
  while (Date.now() - t0 < 600000) {
    round++;
    try {
      const r = await fetch(LIVE_URL + "?cb=" + Date.now(), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
      if (!r.ok) pDl = "HTTP " + r.status;
      else {
        const t = await r.text();
        pDl = (t.match(/\.ts\b/g) || []).length + " chunk(s)";
        if (!name || t.includes(name)) { seen = true; seenVia = "archive.org/download playlist"; break; }
      }
    } catch (e) { pDl = "err " + e.message; }
    if (LIVE_ARCHIVE && name) {
      await discoverLiveDirect();
      pMeta = liveMetaFiles.includes(name) ? "has " + name : liveMetaFiles.length + " file(s), no " + name;
      if (liveDirectUrl) {
        try {
          const r2 = await fetch(liveDirectUrl + "?cb=" + Date.now(), { cache: "no-store", headers: { "User-Agent": "CanalCreator-HLS/1.0" } });
          if (!r2.ok) pPl = "HTTP " + r2.status;
          else {
            const t2 = await r2.text();
            pPl = (t2.match(/\.ts\b/g) || []).length + " chunk(s)";
            if (t2.includes(name)) {
              seen = true; seenVia = "direct item server playlist";
              break;
            }
          }
        } catch (e) { pPl = "err " + e.message; }
        if (round % 3 === 1 && liveDirectBase) { // chunk probes every ~15s (Range may be ignored)
          let directOk = false;
          try {
            const r3 = await fetch(liveDirectBase + "/" + name, { headers: { "User-Agent": "CanalCreator-HLS/1.0", Range: "bytes=0-0" } });
            directOk = r3.ok || r3.status === 206;
            pChunk = "direct HTTP " + r3.status;
          } catch (e) { pChunk = "direct err " + e.message; }
          try {
            const r4 = await fetch("https://archive.org/download/" + LIVE_ID + "/" + name, { headers: { "User-Agent": "CanalCreator-HLS/1.0", Range: "bytes=0-0" } });
            pChunk += " / download HTTP " + r4.status;
          } catch (e) { pChunk += " / download err " + e.message; }
          // Fallback signal: IA throttles playlist fetches from runner IPs
          // (403s, observed minutes into polling) while chunk files serve
          // fine. If the chunk file is on the item server AND IA metadata
          // lists it, in two consecutive probes, announce the download URL —
          // players on residential IPs are not throttled the same way.
          // (A fetched playlist containing the chunk is still preferred and
          // checked every round above.)
          if (directOk && liveMetaFiles.includes(name)) chunkAgree++;
          else chunkAgree = 0;
          if (chunkAgree >= 2) { seen = true; seenVia = "chunk file + metadata (playlist probes throttled)"; break; }
        }
      }
    }
    const elapsed = Date.now() - t0;
    if (elapsed - lastProgress >= 60000) {
      lastProgress = elapsed;
      console.log("  live announce: still waiting for " + (name || "(playlist)") + " (" + Math.round(elapsed / 1000) + "s) [download playlist: " + pDl + "; direct playlist: " + pPl + "; chunk: " + pChunk + "; metadata: " + pMeta + "]");
    }
    // Back off hard when IA is throttling playlist fetches (403/429/503):
    // hammering every few seconds only extends the throttle.
    const throttled = /^HTTP (403|429|503)/.test(pDl) && /^HTTP (403|429|503)/.test(pPl);
    await new Promise((res) => setTimeout(res, throttled ? 15000 : 5000));
  }
  const waited = Math.round((Date.now() - t0) / 1000);
  if (!seen) console.log("  WARNING: first chunk " + (name || "") + " still not visible at the player URL after " + waited + "s — announcing anyway (IA serving lag; the workflow point job re-PATCHes at the end)");
  try {
    const pr = await fetch(ANNOUNCE_FIREBASE + "/channels/" + encodeURIComponent(ANNOUNCE_CHANNEL) + "/hls.json", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: LIVE_URL, startAt, expiresAt }),
    });
    console.log((seen ? "live ready in players: " : "live announce (chunk not yet visible): ") + LIVE_URL + " (Firebase hls HTTP " + pr.status + " after " + waited + "s" + (seenVia ? ", chunk visible via " + seenVia : "") + ")");
  } catch (e) {
    console.log("live announce PATCH failed (" + e.message + ") — streaming anyway: " + LIVE_URL);
  }
}
async function publishLivePlaylist(final) {
  await putLiveRetry(LIVE_PREFIX + "/index.m3u8", buildLivePlaylist(final), "application/vnd.apple.mpegurl");
  if (!final && liveEntries.length) {
    if (LIVE_ARCHIVE) void discoverLiveDirect(); // discover direct host early for probing
    noteLiveVisible(liveEntries[liveEntries.length - 1].name);
    if (liveEntries.length >= LIVE_BUFFER_CHUNKS) void announceLiveReady();
  }
}
function logAnnounceArmed() {
  if (ANNOUNCE_FIREBASE && ANNOUNCE_CHANNEL) {
    console.log("live announce armed: will PATCH Firebase once ~" + LIVE_BUFFER_CHUNKS + " chunks are verifiably being served (watch for the 'live ready in players:' line, then open VLC/watch)");
  } else {
    console.log("live announce NOT armed (renderer was not given --firebase/--channel-id): no 'live ready' line will print from this leg — your repo-root render-all-channels.mjs is an older version; replace it with the latest attached one (the workflow point job still PATCHes Firebase when the leg finishes)");
  }
}
async function checkLiveBase() {
  if (LIVE_ARCHIVE) {
    if (DRY) return;
    if (!process.env.IA_ACCESS_KEY || !process.env.IA_SECRET_KEY) {
      fail("Set IA_ACCESS_KEY and IA_SECRET_KEY env vars (GitHub secrets) for --live-archive");
    }
    console.log("live archive: " + LIVE_URL);
    logAnnounceArmed();
    return;
  }
  if (!LIVE || DRY) return;
  let res;
  try { res = await fetch(LIVE + "/"); }
  catch (e) { fail("cannot reach live upload base " + LIVE + " (" + e.message + ") — check --live-upload / HLS_WORKER_URL"); }
  if (!res.ok) fail("live upload base " + LIVE + " answered HTTP " + res.status);
  console.log("live upload: " + LIVE_URL);
  logAnnounceArmed();
}
function parseProgPlaylist(file) {
  const out = [];
  let pending = null;
  for (const line of String(fs.readFileSync(file, "utf8")).split("\n")) {
    const t = line.trim();
    const m = t.match(/^#EXTINF:([\d.]+)/);
    if (m) pending = Number(m[1]);
    else if (t && !t.startsWith("#") && /\.ts$/i.test(t)) { out.push({ name: path.basename(t), duration: pending || SEG_SEC }); pending = null; }
  }
  return out;
}
async function runStreamingSegment(seg) {
  const label = "segment " + seg._index + ": " + (seg.title || seg.src || "slate") + " (live)";
  const tmpDir = path.join(workDir, "stream-" + seg._index);
  const args = buildSegmentArgs(seg, null, tmpDir);
  console.log("• " + label);
  if (DRY) { console.log("  ffmpeg " + args.join(" ")); return; }
  fs.mkdirSync(tmpDir, { recursive: true });
  const segItems = []; // queued chunks of this segment, in encode order
  let enqueued = 0, lastWarn = 0;
  const listChunks = () => {
    try {
      return fs.readdirSync(tmpDir).filter((n) => /^\d+\.ts$/i.test(n))
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).map((n) => path.join(tmpDir, n));
    } catch (e) { return []; }
  };
  const enqueueOne = (local, k) => {
    const item = { local, duration: SEG_SEC, discontinuity: k === 0 && seg._index > 0 };
    segItems.push(item);
    enqueueLiveUpload(item);
    enqueued++;
  };
  const pump = () => { // enqueue closed chunks only; uploads drain in background
    try {
      const files = listChunks();
      const complete = Math.max(0, files.length - 1);
      while (enqueued < complete) enqueueOne(files[enqueued], enqueued);
    } catch (e) {
      const now = Date.now();
      if (now - lastWarn > 15000) { warn("live enqueue retrying (" + e.message + ")"); lastWarn = now; }
    }
  };
  await new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "inherit", "inherit"] });
    const timer = setInterval(pump, 700);
    p.on("error", (e) => { clearInterval(timer); reject(new Error("ffmpeg failed to start (" + e.message + ")")); });
    p.on("close", (code) => {
      clearInterval(timer);
      if (code !== 0) return reject(new Error(label + " failed with exit code " + code));
      try {
        const files = listChunks();
        while (enqueued < files.length) enqueueOne(files[enqueued], enqueued);
        const prog = parseProgPlaylist(path.join(tmpDir, "prog.m3u8"));
        prog.forEach((pe, k) => {
          const item = segItems[k];
          if (item) { item.duration = pe.duration; if (item.entry) item.entry.duration = pe.duration; }
        });
        // Do NOT wait for uploads here: the next segment starts encoding now
        // while the background queue drains. Temp files are removed once
        // this segment's uploads have drained past this point in the chain.
        liveUploadChain.then(() => { if (!KEEP_WORK) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} } });
        resolve(0);
      } catch (e) { reject(e); }
    });
  });
}

async function uploadAll(out) {
  const base = String(UPLOAD).replace(/\/+$/, "");
  const token = process.env[TOKEN_ENV] || "";
  const stampUp = opt("--window-stamp", new Date(startAt).toISOString().slice(0, 10).replace(/-/g, "") + "-" + String(Math.floor(startAt / 1000) % 100000));
  const prefix = channelSlug + "/" + stampUp;
  const items = [];
  const playlist = fs.readFileSync(path.join(out, "index.m3u8"), "utf8");
  const segNames = playlist.split("\n").map((l) => l.trim()).filter((l) => /\.ts$/i.test(l));
  for (const n of segNames) items.push({ name: n, file: path.join(out, n), type: "video/mp2t" });
  items.push({ name: "index.m3u8", file: path.join(out, "index.m3u8"), type: "application/vnd.apple.mpegurl" }); // playlist last = atomic switch
  const keys = [];
  for (const it of items) {
    const key = prefix + "/" + it.name;
    const res = await fetch(base + "/hls/" + key, { method: "PUT", headers: { "Content-Type": it.type, ...(token ? { "X-Upload-Token": token } : {}) }, body: fs.readFileSync(it.file) });
    if (!res.ok) fail("upload failed for " + key + ": HTTP " + res.status + " " + (await res.text().catch(() => "")).slice(0, 200));
    keys.push(key);
    console.log("  uploaded " + key);
  }
  // prune the previous window this script uploaded (state file lives in outDir)
  const stateFile = path.resolve(opt("--state-file", path.join(out, ".cast-hls-state.json")));
  let prev = [];
  try { prev = (JSON.parse(fs.readFileSync(stateFile, "utf8")).keys || []); } catch (e) {}
  if (prev.length && !flag("--keep")) {
    for (const k of prev.filter((k) => !keys.includes(k))) {
      try { await fetch(base + "/hls/" + k, { method: "DELETE", headers: token ? { "X-Upload-Token": token } : {} }); console.log("  pruned " + k); } catch (e) {}
    }
  }
  try { fs.writeFileSync(stateFile, JSON.stringify({ keys, at: new Date().toISOString() }, null, 2)); } catch (e) {}
  return { url: base + "/hls/" + prefix + "/index.m3u8", keys };
}

(async () => {
  console.log("Canal Creator HLS renderer");
  console.log("window: " + new Date(startAt).toISOString() + " → " + new Date(expiresAt).toISOString() + " (" + totalDur + "s, " + segs.length + " segments, " + W + "x" + H + "@" + FPS + ")");
  for (const s of segs) console.log("  " + s.airStartISO.slice(11, 19) + "  " + String(s.duration).padStart(6) + "s  " + (s.title || s.src || "slate") + (s._gap ? "  [gap slate]" : "") + (!s.src && !s._gap ? "  [slate]" : ""));

  const intermediates = [];
  if (!DRY) { fs.mkdirSync(workDir, { recursive: true }); fs.mkdirSync(outDir, { recursive: true }); }
  await materializeRemoteImages();
  await checkLiveBase();
  if (LIVE || LIVE_ARCHIVE) {
    // Publish a valid (still empty) EVENT playlist immediately so the announced
    // URL serves a live playlist from the start — players that connect early
    // poll it instead of failing on a 404 and giving up.
    if (!DRY) await publishLivePlaylist(false);
    for (const s of segs) await runStreamingSegment(s);
    if (!DRY) {
      await liveUploadChain; // drain background uploads before final publish
      if (liveUploadError) fail("live upload failed: " + (liveUploadError.message || liveUploadError));
      await publishLivePlaylist(true);
      fs.writeFileSync(path.join(outDir, "index.m3u8"), buildLivePlaylist(true));
      fs.writeFileSync(path.join(outDir, "window.json"), JSON.stringify({
        title: manifest.title || "", startAt, expiresAt, durationSeconds: totalDur,
        generatedAt: Date.now(), width: W, height: H, live: true, url: LIVE_URL,
        segments: segs.map((s) => ({ title: s.title || "", at: s.airStartISO, duration: s.duration })),
      }, null, 2));
      if (!KEEP_WORK) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {} }
    }
    console.log("\ndone (live). Playlist: " + LIVE_URL);
    return;
  }
  for (const s of segs) {
    const inter = path.join(workDir, "seg-" + String(s._index).padStart(3, "0") + ".mp4");
    intermediates.push(inter);
    await run("ffmpeg", buildSegmentArgs(s, inter), "segment " + s._index + ": " + (s.title || s.src || "slate"));
  }
  const listFile = path.join(workDir, "concat.txt");
  if (!DRY) fs.writeFileSync(listFile, intermediates.map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join("\n") + "\n");
  const gop = Math.max(1, Math.round(FPS * SEG_SEC));
  const vbNum = (parseFloat(VBIT) || 2500) * (/m/i.test(VBIT) ? 1000 : 1);
  const finalArgs = ["-y", "-f", "concat", "-safe", "0", "-i", listFile,
    "-c:v", "libx264", "-preset", PRESET, "-b:v", VBIT, "-maxrate", VBIT, "-bufsize", Math.round(vbNum * 2) + "k",
    "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", ABIT, "-ar", "48000", "-ac", "2",
    "-f", "hls", "-hls_time", String(SEG_SEC), "-hls_playlist_type", "vod", "-hls_flags", "independent_segments",
    "-hls_segment_filename", path.join(outDir, "%05d.ts"), path.join(outDir, "index.m3u8")];
  await run("ffmpeg", finalArgs, "concat + HLS mux");

  if (!DRY) {
    // inject EXT-X-PROGRAM-DATE-TIME so IPTV apps / players can place the window in time
    const plPath = path.join(outDir, "index.m3u8");
    const lines = fs.readFileSync(plPath, "utf8").split("\n");
    const outLines = []; let cum = 0, pending = null;
    for (const l of lines) {
      const m = l.match(/^#EXTINF:([\d.]+)/);
      if (m) pending = parseFloat(m[1]);
      if (l && !l.startsWith("#") && /\.ts$/i.test(l.trim())) {
        outLines.push("#EXT-X-PROGRAM-DATE-TIME:" + new Date(startAt + cum * 1000).toISOString());
        cum += pending || SEG_SEC; pending = null;
      }
      outLines.push(l);
    }
    fs.writeFileSync(plPath, outLines.join("\n"));
    const windowInfo = {
      title: manifest.title || "", startAt, expiresAt, durationSeconds: totalDur,
      generatedAt: Date.now(), width: W, height: H,
      segments: segs.map((s) => ({ title: s.title || "", at: s.airStartISO, duration: s.duration })),
    };
    fs.writeFileSync(path.join(outDir, "window.json"), JSON.stringify(windowInfo, null, 2));
    if (!KEEP_WORK) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {} }
  }

  let uploaded = null;
  if (UPLOAD && !DRY) { console.log("uploading to " + UPLOAD + " …"); uploaded = await uploadAll(outDir); }
  const result = { hls: { url: uploaded ? uploaded.url : path.join(outDir, "index.m3u8"), startAt, expiresAt } };
  console.log("\ndone. Paste this into the studio's HLS settings (Channel tab):");
  console.log(JSON.stringify(result, null, 2));
  if (!uploaded) console.log("note: not uploaded — host the files in " + path.join(outDir, "index.m3u8") + "'s folder with the /hls/ routes (see README) or re-run with --upload.");
})().catch((e) => fail(e.message || String(e)));
