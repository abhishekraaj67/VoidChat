/**
 * Value-compare dirty check for Settings profile edits.
 *
 * The old dirty flag was a one-way latch: any keystroke set it, only a
 * successful save cleared it — so typing your original name back still
 * triggered "Discard unsaved changes?" on close. Dirty now means the
 * current values actually differ from the last server-confirmed
 * baseline, field by field (exactly the fields Save sends).
 * No trimming: "Ram " vs "Ram" is a real difference the server would
 * store, so it stays dirty.
 */
export interface ProfileDraft {
  displayName: string;
  bio: string;
  photo: string;
  privacy: { lastSeen: string; photo: string; readReceipts?: boolean };
}

export function isProfileDirty(
  baseline: ProfileDraft | null,
  current: ProfileDraft | null,
): boolean {
  if (!current) return false;
  // No baseline yet (profile still loading): treat edits as dirty so
  // the discard guard never silently drops them.
  if (!baseline) return true;
  return baseline.displayName !== current.displayName
    || baseline.bio !== current.bio
    || baseline.photo !== current.photo
    || baseline.privacy.lastSeen !== current.privacy.lastSeen
    || baseline.privacy.photo !== current.privacy.photo
    || (baseline.privacy.readReceipts !== false) !== (current.privacy.readReceipts !== false);
}

/** Snapshot only the save-payload fields, detached from later edits. */
export function profileDraftOf(p: ProfileDraft): ProfileDraft {
  return {
    displayName: p.displayName,
    bio: p.bio,
    photo: p.photo,
    privacy: { lastSeen: p.privacy.lastSeen, photo: p.privacy.photo, readReceipts: p.privacy.readReceipts !== false },
  };
}
