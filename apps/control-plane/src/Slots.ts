/** Per-tenant concurrency slots (pure; stored by the TenantDO). */

/** Slots older than this are considered leaked and reclaimed. */
export const SLOT_STALE_MS = 6 * 60 * 60 * 1000;

/** Pure: grant a slot to `sessionKey` given the current holders. */
export const takeSlot = (
  slots: Readonly<Record<string, number>>,
  sessionKey: string,
  max: number,
  now: number,
): { readonly granted: boolean; readonly slots: Record<string, number> } => {
  const live: Record<string, number> = {};
  for (const [key, at] of Object.entries(slots)) if (now - at < SLOT_STALE_MS) live[key] = at;
  if (sessionKey in live) return { granted: true, slots: live };
  if (Object.keys(live).length >= max) return { granted: false, slots: live };
  return { granted: true, slots: { ...live, [sessionKey]: now } };
};
