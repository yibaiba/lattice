import YAML from 'yaml';

export interface ParsedFrontmatter<T = Record<string, unknown>> {
  data: T;
  body: string;
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseFrontmatter<T = Record<string, unknown>>(
  content: string,
): ParsedFrontmatter<T> {
  const m = content.match(FM_RE);
  if (!m) {
    return { data: {} as T, body: content };
  }
  const rawYaml = m[1] ?? '';
  const body = m[2] ?? '';
  const parsed = (YAML.parse(rawYaml) ?? {}) as T;
  return { data: parsed, body };
}

export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string {
  const yamlStr = YAML.stringify(data, { lineWidth: 100 }).trimEnd();
  const cleanBody = body.replace(/^\r?\n+/, '');
  return `---\n${yamlStr}\n---\n\n${cleanBody}${cleanBody.endsWith('\n') ? '' : '\n'}`;
}
