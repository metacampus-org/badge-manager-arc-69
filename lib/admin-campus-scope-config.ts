/**
 * Edge-safe ADMIN_CAMPUS_SCOPES parser. Kept separate from the catalog
 * wrapper so middleware and token verification can import it without
 * pulling in the SQLite catalog store.
 */

export function parseAdminCampusScopes(raw?: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  const source = raw ?? process.env.ADMIN_CAMPUS_SCOPES
  if (!source) return map
  for (const part of source.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) continue
    const email = trimmed.slice(0, colon).trim().toLowerCase()
    const rest = trimmed.slice(colon + 1).trim()
    if (!email || !rest) continue
    const tokens = rest
      .split('+')
      .map((t) => t.trim())
      .filter(Boolean)
    if (!tokens.length) continue
    const existing = map.get(email) || []
    for (const t of tokens) {
      if (!existing.some((e) => e.toLowerCase() === t.toLowerCase())) existing.push(t)
    }
    map.set(email, existing)
  }
  return map
}

/** Tokens configured for this email, or null when the session is a super admin (all campuses). */
export function campusScopeTokensFor(email: string, isSuperAdmin: boolean, raw?: string): string[] | null {
  if (isSuperAdmin) return null
  return parseAdminCampusScopes(raw).get(email.trim().toLowerCase()) || []
}
