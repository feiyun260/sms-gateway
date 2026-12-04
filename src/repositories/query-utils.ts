export function timestamps(input: { createdAt?: Date; updatedAt?: Date }) {
  const createdAt = input.createdAt ?? new Date();
  return { createdAt, updatedAt: input.updatedAt ?? createdAt };
}

export function normalizeLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.max(0, Math.min(Math.trunc(limit), 2_147_483_647)) : 0;
}

export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function definedChanges<T extends object>(changes: T): Partial<T> {
  return Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as Partial<T>;
}
