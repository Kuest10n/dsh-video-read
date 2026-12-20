export function formatSubtitleClock(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const totalMs = Math.round(total * 1000);
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const m = Math.floor(totalSeconds / 60) % 60;
  const h = Math.floor(totalSeconds / 3600);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return {
    srt: `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`,
    vtt: `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`,
  };
}

function clampCues(cues, maxChars) {
  if (!Array.isArray(cues)) return [];
  let budget = maxChars;
  const out = [];
  for (const cue of cues) {
    if (budget <= 0) break;
    const text = String(cue?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const entry = { ...cue, text };
    if (text.length > budget) {
      entry.text = `${text.slice(0, Math.max(0, budget - 1))}…`;
    }
    out.push(entry);
    budget -= entry.text.length + 1;
    if (entry.text.length > text.length) break;
  }
  return out;
}

export function renderSrt(cues, { maxChars = Infinity } = {}) {
  const list = clampCues(cues, maxChars);
  const blocks = [];
  for (let i = 0; i < list.length; i += 1) {
    const cue = list[i];
    const from = formatSubtitleClock(cue.from).srt;
    const to = formatSubtitleClock(Math.max(cue.to ?? cue.from + 1, cue.from + 0.2)).srt;
    blocks.push(`${i + 1}\n${from} --> ${to}\n${cue.text}\n`);
  }
  return `${blocks.join('\n')}\n`;
}

export function renderVtt(cues, { maxChars = Infinity } = {}) {
  const list = clampCues(cues, maxChars);
  const blocks = ['WEBVTT\n'];
  for (const cue of list) {
    const from = formatSubtitleClock(cue.from).vtt;
    const to = formatSubtitleClock(Math.max(cue.to ?? cue.from + 1, cue.from + 0.2)).vtt;
    blocks.push(`${from} --> ${to}\n${cue.text}\n\n`);
  }
  return blocks.join('');
}

export function parseChapters(chapters, durationSec = null) {
  if (!Array.isArray(chapters) || chapters.length === 0) return [];
  const total = Number(durationSec) > 0 ? Number(durationSec) : null;
  const out = [];
  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i] ?? {};
    const start = Number(ch.start_time);
    if (!Number.isFinite(start)) continue;
    const nextRaw = Number(chapters[i + 1]?.start_time);
    let end = Number(ch.end_time);
    if (!Number.isFinite(end) || end <= start) {
      end = Number.isFinite(nextRaw) ? nextRaw : (total ?? start);
    }
    if (Number.isFinite(end) && end < start) end = start;
    const title = String(ch.title ?? '').replace(/\s+/g, ' ').trim();
    out.push({
      index: out.length + 1,
      start: Math.max(0, start),
      end: Math.max(0, end),
      ...(title ? { title } : {}),
    });
  }
  return out;
}

const CLIP_EXTENSIONS = new Set(['mp4', 'webm', 'mkv', 'avi', 'mov', 'm4a', 'mp3', 'flv', 'ts']);

export function clipExtension(mediaFile) {
  const ext = String(mediaFile ?? '').split('.').pop()?.toLowerCase() ?? '';
  return CLIP_EXTENSIONS.has(ext) ? ext : 'mp4';
}

export function buildClipArgs({ input, output, start, end, mode = 'copy', hasAudio = true }) {
  const duration = Math.max(0.1, end - start);
  const common = ['-ss', String(start), '-t', String(duration), '-i', String(input)];
  if (mode === 'copy') {
    return [...common, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-y', String(output)];
  }
  const audio = hasAudio
    ? ['-c:a', 'aac', '-b:a', '128k']
    : ['-an'];
  return [
    ...common,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    ...audio,
    '-y',
    String(output),
  ];
}
