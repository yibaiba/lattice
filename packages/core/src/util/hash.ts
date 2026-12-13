import crypto from 'node:crypto';

export function sha256(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function shortHash(input: string | Buffer): string {
  return sha256(input).slice(0, 12);
}

/**
 * Normalize build/test/runtime errors into a stable fingerprint by removing
 * absolute paths, line/column numbers, timestamps, memory addresses, and PIDs.
 */
export function normalizeErrorFingerprint(rawError: string): string {
  const lines = rawError
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const errorLines = lines
    .filter((line) =>
      /\b(error|failed|fail|exception|ts\d{4}|syntaxerror|typeerror|referenceerror|assertionerror|panic|traceback)\b/i.test(
        line,
      ),
    )
    .slice(0, 5);

  const basis = (errorLines.length > 0 ? errorLines : lines.slice(-3)).join('\n');
  const normalized = basis
    .replace(/\/[\w./-]+/g, '<PATH>')
    .replace(/[A-Za-z]:\\[\w.\\-]+/g, '<PATH>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    .replace(/:\d+:\d+/g, ':<L>:<C>')
    .replace(/\bline \d+\b/gi, 'line <L>')
    .replace(/0x[0-9a-f]+/gi, '<HEX>')
    .replace(/\b\d+ms\b/g, '<MS>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  return `err_${shortHash(normalized || 'unknown')}`;
}
