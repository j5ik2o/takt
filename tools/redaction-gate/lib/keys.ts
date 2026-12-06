// Result keys name a dimension and the run that hit it (`13.previewCoversFlush.lines`, `12p.FEnr.compact.chars`).

/** The dimension a key belongs to. */
export function dimensionOf(key: string): string {
  const parts = key.split('.');
  if (parts[0] === '12p') return parts[1] === 'from' || parts[1] === 'pushedOut' ? parts.slice(0, 2).join('.') : '12p';
  if (parts[0] === '12p(1)') return '12p(1)';
  if (['11', '12', '13', '14'].includes(parts[0]!)) return parts.slice(0, 2).join('.');
  return key;
}

/** Gated dimensions must be 0 (design 8.1); the rest are records. */
export function isGated(dimension: string): boolean {
  if (dimension.startsWith('12p.') || dimension === '12p(1)' || dimension.startsWith('11.')) return false;
  return /^(1|2|3|4|5|6|7|8|9|10|12|12p|13|14)(\.|$)/.test(dimension);
}
