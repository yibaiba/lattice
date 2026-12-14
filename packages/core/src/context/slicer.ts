import fs from 'node:fs';
import {
  normalizeRelPath,
  resolvePathWithinRepo,
  sha256,
  truncateUtf8Bytes,
} from '../util/index.js';

export interface SliceResult {
  ref: string;
  file: string;
  mode: 'full' | 'lines' | 'heading' | 'symbol';
  found: boolean;
  startLine?: number;
  endLine?: number;
  content: string;
  contentSha: string;
  truncated: boolean;
  error?: string;
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * Slices a file reference supporting:
 * - `path/to/file.md#heading-slug` (Markdown section slice)
 * - `path/to/file.ts:10-45` (1-based inclusive line slice)
 * - `path/to/file.ts#symbolName` (Exported function/class/interface/type slice)
 * - `path/to/file.ts` (capped full read)
 */
export function sliceReference(repoRoot: string, ref: string, maxBytes = 4096): SliceResult {
  const trimmed = ref.trim();
  let relFile = trimmed;
  let selector = '';
  let mode: SliceResult['mode'] = 'full';

  const lineMatch = trimmed.match(/^(.+):(\d+)(?:-(\d+))?$/);
  const hashIdx = trimmed.indexOf('#');

  if (lineMatch && hashIdx === -1) {
    relFile = lineMatch[1]!;
    selector = `${lineMatch[2]}-${lineMatch[3] ?? lineMatch[2]}`;
    mode = 'lines';
  } else if (hashIdx > 0) {
    relFile = trimmed.slice(0, hashIdx);
    selector = trimmed.slice(hashIdx + 1);
    mode = relFile.toLowerCase().endsWith('.md') ? 'heading' : 'symbol';
  }

  const normFile = normalizeRelPath(relFile);
  const resolved = resolvePathWithinRepo(repoRoot, relFile);
  if (!resolved.withinRepo) {
    return {
      ref: trimmed,
      file: normFile,
      mode,
      found: false,
      content: '',
      contentSha: '',
      truncated: false,
      error: resolved.escapedViaSymlink
        ? `Path escapes repository root via symlink: ${normFile}`
        : 'Path escapes repository root',
    };
  }
  const absPath = resolved.realPath;
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    return {
      ref: trimmed,
      file: normFile,
      mode,
      found: false,
      content: '',
      contentSha: '',
      truncated: false,
      error: `File not found: ${normFile}`,
    };
  }

  const raw = fs.readFileSync(absPath, 'utf8');
  const lines = raw.split(/\r?\n/);

  let startLine = 1;
  let endLine = lines.length;
  let extracted = raw;

  if (mode === 'lines') {
    const [s, e] = selector.split('-').map((n) => Number.parseInt(n, 10));
    startLine = Math.max(1, s ?? 1);
    endLine = Math.min(lines.length, e ?? startLine);
    if (startLine > lines.length) {
      return {
        ref: trimmed,
        file: normFile,
        mode,
        found: false,
        content: '',
        contentSha: '',
        truncated: false,
        error: `Line ${startLine} exceeds file length (${lines.length})`,
      };
    }
    extracted = lines.slice(startLine - 1, endLine).join('\n');
  } else if (mode === 'heading') {
    const targetSlug = slugifyHeading(selector);
    let foundIdx = -1;
    let foundLevel = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = (lines[i] ?? '').match(/^(#{1,6})\s+(.+)$/);
      if (!m) continue;
      const headingText = (m[2] ?? '').trim();
      if (
        slugifyHeading(headingText) === targetSlug ||
        headingText.toLowerCase() === selector.toLowerCase() ||
        headingText.toLowerCase().includes(selector.toLowerCase())
      ) {
        foundIdx = i;
        foundLevel = (m[1] ?? '#').length;
        break;
      }
    }
    if (foundIdx === -1) {
      return {
        ref: trimmed,
        file: normFile,
        mode,
        found: false,
        content: '',
        contentSha: '',
        truncated: false,
        error: `Heading '#${selector}' not found in ${normFile}`,
      };
    }
    let stopIdx = lines.length;
    for (let i = foundIdx + 1; i < lines.length; i++) {
      const m = (lines[i] ?? '').match(/^(#{1,6})\s+/);
      if (m && (m[1] ?? '#').length <= foundLevel) {
        stopIdx = i;
        break;
      }
    }
    startLine = foundIdx + 1;
    endLine = stopIdx;
    extracted = lines.slice(foundIdx, stopIdx).join('\n');
  } else if (mode === 'symbol') {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const symRe = new RegExp(
      `(?:^|\\s)(?:export\\s+)?(?:default\\s+)?(?:public\\s+|internal\\s+|protected\\s+|open\\s+|abstract\\s+|final\\s+|sealed\\s+|data\\s+|static\\s+)?(?:async\\s+|suspend\\s+)?(?:function|class|interface|type|const|let|enum|def|func|fun|fn|struct|trait|record|protocol|module|mixin)\\s+${escaped}\\b|\\b(?:public|protected|internal)\\s+(?:static\\s+|final\\s+)?[A-Za-z0-9_<>,?\\[\\]]+\\s+${escaped}\\s*\\(`,
    );
    const foundIdx = lines.findIndex((l) => symRe.test(l));
    if (foundIdx === -1) {
      return {
        ref: trimmed,
        file: normFile,
        mode,
        found: false,
        content: '',
        contentSha: '',
        truncated: false,
        error: `Symbol '${selector}' not found in ${normFile}`,
      };
    }
    // Extract bounded block (up to 60 lines or balanced braces)
    let depth = 0;
    let sawBrace = false;
    let stopIdx = Math.min(lines.length, foundIdx + 60);
    for (let i = foundIdx; i < Math.min(lines.length, foundIdx + 120); i++) {
      const l = lines[i] ?? '';
      for (const ch of l) {
        if (ch === '{') {
          depth += 1;
          sawBrace = true;
        } else if (ch === '}') {
          depth -= 1;
        }
      }
      if (sawBrace && depth <= 0 && i > foundIdx) {
        stopIdx = i + 1;
        break;
      }
    }
    startLine = foundIdx + 1;
    endLine = stopIdx;
    extracted = lines.slice(foundIdx, stopIdx).join('\n');
  }

  let truncated = false;
  if (Buffer.byteLength(extracted, 'utf8') > maxBytes) {
    extracted = truncateUtf8Bytes(extracted, maxBytes, '\n... [truncated]');
    truncated = true;
  }

  return {
    ref: trimmed,
    file: normFile,
    mode,
    found: true,
    startLine,
    endLine,
    content: extracted,
    contentSha: sha256(extracted),
    truncated,
  };
}

/**
 * Slices multiple references with content-hash deduplication and strict total byte cap
 * (directly preventing Trellis #464, #532, #535 context bloat bugs).
 */
export function sliceContextBundle(
  repoRoot: string,
  refs: string[],
  opts: { perItemMaxBytes?: number; totalMaxBytes?: number } = {},
): { slices: SliceResult[]; totalBytes: number; deduplicatedCount: number } {
  const perItemMaxBytes = opts.perItemMaxBytes ?? 2048;
  const totalMaxBytes = opts.totalMaxBytes ?? 8192;

  const seenHashes = new Set<string>();
  const slices: SliceResult[] = [];
  let totalBytes = 0;
  let deduplicatedCount = 0;

  for (const ref of refs) {
    const res = sliceReference(repoRoot, ref, perItemMaxBytes);
    if (!res.found) {
      slices.push(res);
      continue;
    }
    if (seenHashes.has(res.contentSha)) {
      deduplicatedCount += 1;
      continue;
    }
    const size = Buffer.byteLength(res.content, 'utf8');
    if (totalBytes + size > totalMaxBytes && slices.length > 0) {
      break;
    }
    seenHashes.add(res.contentSha);
    totalBytes += size;
    slices.push(res);
  }

  return { slices, totalBytes, deduplicatedCount };
}
