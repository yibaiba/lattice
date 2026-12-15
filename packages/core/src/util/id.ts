export function shortId(prefix: string): string {
  const bytes = process.getBuiltinModule('node:crypto').randomBytes(4).toString('hex');
  return `${prefix}-${bytes}`;
}

export function eventId(): string {
  const ts = Date.now().toString(36);
  const rand = process.getBuiltinModule('node:crypto').randomBytes(4).toString('hex');
  return `evt_${ts}_${rand}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
