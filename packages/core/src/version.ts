export const LATTICE_VERSION = '0.1.14';
export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 13;

export function isSupportedNodeVersion(version: string): boolean {
  const [majRaw, minRaw] = version.replace(/^v/i, '').split('.');
  const maj = Number.parseInt(majRaw ?? '0', 10);
  const min = Number.parseInt(minRaw ?? '0', 10);
  if (!Number.isFinite(maj) || !Number.isFinite(min)) return false;
  return maj > MIN_NODE_MAJOR || (maj === MIN_NODE_MAJOR && min >= MIN_NODE_MINOR);
}
