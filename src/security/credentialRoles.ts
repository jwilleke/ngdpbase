/**
 * The step-down for a bearer credential (#3035), shared by the bearer
 * middleware that builds the subject and the PIP that resolves its roles
 * (#2256), so both give one answer.
 */
type RoleLevelsLike = { roleRequiredAal?: () => Record<string, number> };
type RolesAtSignInLike = { rolesAtSignIn?: (roles: readonly string[], signInAal: number, cap?: number) => { kept: string[]; steppedDown: string[] } };

/**
 * The roles a credential with no sign-in level may act with (#3035): those a
 * sign-in at AAL 1 reaches, read WITHOUT the account's cap and WITHOUT the
 * lowering of a shipped level no factor reaches — a missing level is not a
 * weak sign-in, it is no sign-in, so every role whose own `required-aal` is
 * above 1 (`admin`, `user-admin`) steps down. Roles at 1 are kept, so a
 * non-admin ingest account still drafts.
 */
export function rolesWithoutLevel(roleManager: RoleLevelsLike | null | undefined, roles: readonly string[], authManager: RolesAtSignInLike | null | undefined): string[] {
  const atAal1 = authManager?.rolesAtSignIn ? authManager.rolesAtSignIn(roles, 1).kept : [...roles];
  const declared = roleManager?.roleRequiredAal?.();
  // Without the role catalogue, fail closed: only roles no level is declared for stay.
  return atAal1.filter((role) => (declared ? (declared[role] ?? 1) : 2) <= 1);
}
