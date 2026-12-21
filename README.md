# Pre-rendered HLS tools

`render-channel-hls.mjs` turns a schedule window into **one HLS playlist with
the overlays burned into the frames**. It runs in bursts on a normal PC (or a
scheduled free CI job) *ahead of air time* — nothing needs to stay on 24/7.
Viewers then play a single `.m3u8` (see "Live HLS mode" in `src/README.md`).

## Requirements

- Node 18+
- ffmpeg + ffprobe on PATH ([ffmpeg.org](https://ffmpeg.org/download.html))
- A font file for the burned ticker/clock (`--font PATH`, `HLS_FONT` env, or a
  system DejaVu/Arial is auto-detected; without one those overlays are skipped)
- Direct-file sources you have the rights to re-encode. **YouTube/Vimeo embeds
  cannot be captured into a burn** — schedule those windows with the normal
  player instead (the watch page falls back automatically).

## Usage

```sh
# preview the exact ffmpeg commands, render nothing:
node render-channel-hls.mjs manifest.json --dry-run

# render a window into ./hls-out/<channel>-<stamp>/  (index.m3u8 + %.ts segments)
node render-channel-hls.mjs manifest.json --channel my-channel

# render + upload to your Cloudflare Worker (segments first, playlist last,
# previous window pruned automatically via .cast-hls-state.json):
UPLOAD_TOKEN=... node render-channel-hls.mjs manifest.json \
  --upload https://canal-videos.<you>.workers.dev --channel my-channel
```

Then paste the printed `{"hls": {...}}` URL/start/end into the studio's
**Channel tab → Pre-rendered HLS feed** panel and Publish.

## Manifest

See `manifest.example.json`. Key points:

- `startAt` is the wall-clock moment segment 1 airs; `segments[].at` is a
  seconds offset from it (`HH:MM:SS` offset and ISO absolute also accepted;
  omit `at` to continue where the previous segment ended). Gaps auto-fill
  with black slates; overlaps are an error.
- A segment with no `src` renders a colour slate (`color`, default black).
- `bugs[]`: `x`/`y`/`w` are % of frame (top-left), `from`/`to` seconds within
  the segment (`to: null` = to the end), `opacity` 0–100. PNGs are the safe
  choice; animated GIFs may not loop perfectly.
- `ticker` is one scrolling line for the whole window (approximation of the
  live ticker: single pass scrolling with a gap, bottom or top).
- `clock` is rendered from per-minute images, so `HH:MM` is exact and
  `HH:MM:SS` shows `:00` seconds. Segments longer than ~4 h skip the clock.
- Not rendered in v1: ECP squeeze/menus, subtitles, per-video dog animations.
  The live overlays still exist in fallback mode; HLS mode hides the DOM ones.
- Output is a VOD-style playlist with `#EXT-X-PROGRAM-DATE-TIME` per segment.
  At 720p/2.5 Mbps a window costs ~1.1 GB/hour of storage — size the window
  to your R2 free tier (10 GB) and re-render daily, or lower the bitrate.

## Scheduling renders for free (optional)

- **Your own PC:** run it once for tomorrow's window while you're at the
  machine; nothing stays on. This is the simplest path and the usual one.
- **GitHub Actions (public repo):** a cron workflow runs the same renderer
  and uploads to the same Worker, so your PC never needs to be on. Standard
  runners are free on public repos (private repos get 2,000 min/month).
  Setup, once:
  1. Create a **public** GitHub repo (any name, e.g. `canal-hls`). Public
     matters: free minutes, and the daily state commit keeps scheduled
     workflows from being auto-disabled after 60 days of inactivity.
  2. Add these files at the repo root, copied from `src/tools/` here:
     `render-channel-hls.mjs`, the template workflow as
     `.github/workflows/render-hls.yml`, `hls-state.json` (from
     `github-actions/hls-state.json`), and your tuned manifest as
     `manifest.json` (start from `manifest.example.json`; segment `at`
     offsets are relative, so one manifest is your daily template — its
     `src` URLs must be reachable by GitHub's runners, i.e. direct
     files/R2/Archive links, not your home network).
  3. Repo **Settings → Secrets and variables → Actions**:
     secret `UPLOAD_TOKEN` (the same token as your Worker), and variables
     `WORKER_URL` (e.g. `https://canal-videos.you.workers.dev`) and
     `CHANNEL_SLUG`. Optional but recommended: variables `FIREBASE_DB_URL`
     and `CHANNEL_ID` — then each run also PATCHes the channel's `hls`
     record itself, so the studio never needs manual edits. Leave them
     blank to paste the printed JSON into the studio yourself each day.
     Never commit the token or any secret into the manifest/repo files.
  4. **Smoke-test first:** Actions tab → the workflow → Run workflow, with
     a tiny throwaway manifest (e.g. one 60 s slate segment) and a
     `start_at` ~10 minutes ahead. Confirm the job goes green, open the
     printed `.m3u8` URL, then point a test channel at it. Only then swap
     in the real manifest.
  5. Enable the schedule (it is on by default once pushed): daily 04:17 UTC
     it renders the window starting tomorrow 06:00 UTC, uploads segments
     then playlist, prunes yesterday's window (via the committed
     `hls-state.json`), and updates the channel record. GitHub cron can be
     delayed or dropped under load — rendering ~26 h ahead absorbs that.
  6. Mind the job clock: GitHub-hosted jobs cap at 6 hours. At 720p the
     two-pass encode usually runs at a multiple of realtime, but test your
     window length from the ffmpeg speed in the job log; if a 24 h window
     won't fit, render 12 h windows (change the cron/start math in the
     workflow) rather than raising the timeout.
- **Oracle Cloud Always Free VM:** the only $0 way to have a *genuinely live*
  (realtime-pushed) burned-in stream — see `src/README.md`. Capacity for a
  free VM is intermittent and signup needs a card for identity checks.

## Without Cloudflare

Cloudflare is only the default in the renderer's `--upload` mode. Omit
`--upload` and it just leaves a folder (`index.m3u8` + segments +
`window.json`) that any static host can serve — the watch page only needs
people to be able to GET the playlist and segments with CORS. Free options,
in order of fit for full-length windows:

1. **Internet Archive (best free fit for long windows).** Archive.org
   hosts files on ordinary item pages with effectively unlimited storage
   and bandwidth for this scale, direct hotlinks, and permissive CORS.
   Get your S3-style keys at archive.org → account → "S3 keys", store them
   as GitHub secrets (`IA_ACCESS_KEY` / `IA_SECRET_KEY`), and in the
   workflow upload the rendered folder as one new item per day (e.g.
   `canal-<channel>-<stamp>`) with the `internetarchive` Python package
   (`pip install internetarchive`, then its `upload()` API), or the `ia`
   CLI. The playback URL is then
   `https://archive.org/download/<item-id>/index.m3u8`. Items are public,
   uploads of hundreds of small files take a few minutes, and there is no
   pruning problem: old items just sit there (or delete them in the
   workflow if you care). Do not upload anything you don't have the rights
   to host publicly.
2. **Oracle Cloud Object Storage, Always Free tier (best quotas, most
   setup).** 20 GB storage and a very generous egress allowance, S3-
   compatible API. Create a bucket, allow public reads (or a
   pre-authenticated request prefix), create a customer secret key for
   your user, then in GitHub Actions `aws s3 sync <rendered-folder>
   s3://<bucket>/<stamp>/ --endpoint-url
   https://<namespace>.compat.objectstorage.<region>.oraclecloud.com`
   with the keys as secrets. The watch URL is the bucket's public/S3 URL
   for `<stamp>/index.m3u8`.
3. **GitHub Pages (zero new accounts, short windows only).** Template:
   `github-actions/render-hls-pages.yml` — renders locally in the job and
   force-publishes the folder as a single-commit `gh-pages` branch
   (JamesIves deploy action), served at
   `https://<owner>.github.io/<repo>/<stamp>/index.m3u8`. No secrets, no
   pruning state. Hard limits bite fast, though: published sites should
   stay under ~1 GB and GitHub's soft bandwidth cap is 100 GB/month, so at
   720p/2.5 Mbps this only suits short windows (roughly 30 minutes), or
   longer ones at 480p/low bitrate, and heavy traffic can get the site throttled or
   disabled. Great for testing the whole pipeline; treat it as a demo host.
   (Size note: at 720p/2.5 Mbps a window is ~18.75 MB/minute, so keep
   Pages windows to ~30 minutes; longer windows belong on Archive/Oracle.)
4. **Any dumb static host / your own web space** (Neocities with room to
   spare, a GitLab Pages project, Hugging Face dataset repos, Backblaze
   B2's free tier, ...): same idea — get the rendered folder onto it by
   whatever upload path it offers, then point the studio at its
   `index.m3u8`. Watch the storage math (renderer bitrate × window hours)
   and bandwidth terms; several free tiers above are sized for web pages,
   not video.

Whichever host: keep each window under its own path/stamp (segments are
served cache-friendly/immutable), update the channel's `hls.url` when a
new window lands (the GitHub workflows do this via Firebase when the
variables are set), and remember the fallback engine covers any gap.

### "Generate a 20 s chunk every 10 s and delete old ones" — why not on Actions/Pages

A rolling DVR window (keep the last N segments, delete the rest) is the
right idea for a *live encoder*, and our pre-render already deletes old
chunks at window scale: each daily publish replaces the previous window.
But a 10-second generation cadence cannot run through GitHub Actions +
Pages, for three independent reasons:

1. **Scheduling floor.** GitHub cron is effectively floored at 5-minute
   intervals and scheduled runs are regularly delayed or dropped under
   load. A job also pays minutes of overhead (runner start, checkout,
   ffmpeg install) before encoding anything. There is no 10-second loop;
   the overlapping 2× generation (20 s of content every 10 s) is what one
   continuous ffmpeg process does naturally, not separate jobs.
2. **Publish lag.** Every segment batch would be a git push to `gh-pages`
   plus a Pages rebuild, which lags by minutes and is rate-limited per
   hour. Playback would chase publishes, not the encoder clock.
3. **Latency floor.** With 20 s segments a normal HLS player holds back
   2–3 segments before playing, so live latency is 40 s+ even with a
   perfect encoder — and minutes once publish lag is added.

Segment length also does **not** save storage; the retention window does.
At 2.5 Mbps (720p): 18.75 MB/minute regardless of segment size (a 20 s
segment is just a ~6.5 MB file; 6 s segments are ~1.9 MB files with the
same total). So on Pages, storage is bounded by window length: ~560 MB
for a 30-minute window, ~1.1 GB for an hour — keep Pages windows to
~30 minutes at 720p, or use 480p/~800 kbps (~360 MB/hour) for longer.

Nearest feasible equivalents:

- **Daily pre-rendered window (recommended, already built):** one job a
  day renders the whole window ahead of air time and publishes once; the
  previous window is deleted by that publish. Same viewer experience, no
  cadence problem. Use `segmentSeconds: 20` in the manifest if you want
  fewer, larger files (faster publishes) — it changes file count, not size.
- **Batched rolling window (borderline, more machinery):** cron every
  15 min, each run renders a 30-minute slice starting ~45 minutes ahead
  of air time, appends it to a cumulative playlist, and prunes segments
  older than ~90 minutes. Storage stays bounded to the retained window
  and viewers still land at the correct schedule position via `startAt`,
  but it needs append/prune playlist handling in the renderer and still
  pays job overhead every 15 minutes.
- **True 20 s rolling chunks:** only with an encoder running continuously
  (your PC while on, or a free Oracle VM) writing HLS locally with
  `-hls_time 20 -hls_list_size <N>` and deleting old segments itself,
  served directly or synced to object storage — GitHub Actions/Pages
  cannot be in that loop at 10-second cadence.
