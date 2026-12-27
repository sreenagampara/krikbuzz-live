export function parseSince(raw: unknown): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: 0 };
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    return { ok: false };
  }
  return { ok: true, value };
}
