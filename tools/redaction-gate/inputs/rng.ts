/**
 * The linear congruential generator of the comparison rig, with design 8.2 applied:
 * the product is taken modulo 2^32 (Math.imul) so it never passes 2^53, and choices use the high bits.
 */
export function lcg(seed0: number): { pick: (n: number) => number; unit: () => number } {
  let seed = seed0;
  const unit = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  return { unit, pick: (n) => Math.floor(unit() * n) };
}
