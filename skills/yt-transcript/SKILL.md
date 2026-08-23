---
name: yt-transcript
description: Fetch the transcript (captions) of a YouTube video from its URL or video ID. Use when the user shares a YouTube link and asks to summarize, analyze, or otherwise work with the video's content.
---

# YouTube Transcript

You cannot watch videos. You CAN fetch transcripts — network access is available via `bash`.

## Steps

1. **Determine the video's ORIGINAL language** (cheap metadata call, no download):
   ```bash
   python3 -m yt_dlp --skip-download --print "%(language)s|%(title)s" "<URL>"
   ```
   If `%(language)s` is empty/unknown, fall back to judging from title/description
   (or ask the user). Never guess from available subtitle tracks alone — translated
   tracks outnumber originals.

2. **Fetch exactly ONE transcript: the original-language one.** Never fetch more than
   one at once. Install once if needed: `python3 -m pip install --user yt-dlp`.
   ```bash
   cd /tmp && python3 -m yt_dlp --skip-download --write-auto-subs --write-subs \
     --sub-langs "<lang>" --sub-format vtt \
     --extractor-args "youtube:player_client=tv,android,web_safari,mweb" \
     -o "ytvid" "<URL>"
   ```
   `<lang>` is the code from step 1 (e.g. `de`, `en`). Prefer manual subs over
   auto-generated (`-lang` vs `-lang-orig`) if both appear.
   The `--extractor-args` client list is required; defaults often fail with
   "The page needs to be reloaded". Retry with different clients if it errors.
   If no captions in the original language exist at all, say so and ask how to proceed —
   do not silently substitute a translation.

3. **Fallback — captions via watch page** (only if yt-dlp fails after retries):
   ```bash
   curl -s "https://www.youtube.com/watch?v=<ID>" -H "User-Agent: Mozilla/5.0" -o /tmp/yt.html
   ```
   Extract `"captionTracks":[...]` with python (`re` + `json.loads`); pick ONLY the track
   in the original language from step 1 (manual `kind != asr` preferred over
   auto-generated; skip any track whose `vssId` starts with `t.` — those are translations), then:
   ```bash
   curl -s "<baseUrl>" -H "User-Agent: Mozilla/5.0" -o /tmp/transcript.vtt
   ```
   If the response is empty (common — YouTube often blocks direct timedtext requests),
   report that both methods failed.

4. **Clean VTT → plain text** (strip timestamps, tags, duplicate lines) and save,
   e.g. `/tmp/transcript.txt`. Read it and proceed with the user's task.

## Notes

- Timestamped links like `?v=...&t=929s` are fine; ignore the `t` param unless asked.
- Original language only: translations lose nuance and distort quotes.
- One transcript per run — no `all,-live_chat` shotgun fetching.
- State clearly that you worked from the transcript, not the visuals.
