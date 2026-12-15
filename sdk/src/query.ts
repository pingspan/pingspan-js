/** A query string from camelCase options, with snake_case names; undefined values are left out. */
export function query(q: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  for (const [name, value] of Object.entries(q))
    if (value !== undefined)
      p.set(
        name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
        String(value),
      );
  const s = p.toString();
  return s ? `?${s}` : "";
}
