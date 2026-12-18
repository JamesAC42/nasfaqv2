// The account picker on /admin/enforcement: which accounts it lists and in what order, what typing or
// pasting turns into picks, and which accounts stay ticked when a case is loaded again. Plain
// JavaScript so `npm test` can run it without a build (enforcement-picks.test.mjs).

/**
 * @typedef {import("../components/admin/admin-api").AltAccount} AltAccount
 * @typedef {import("../components/admin/admin-api").AltKind} AltKind
 * @typedef {import("../components/admin/admin-api").AltEntry} AltEntry
 * @typedef {import("../components/admin/admin-api").AltLead} AltLead
 * @typedef {import("../components/admin/admin-api").DirectoryUser} DirectoryUser
 */

/**
 * One account picked for the case. `id` is null for a typed or pasted name that isn't matched yet.
 * @typedef {{ id: number | null; label: string }} Pick
 */

/**
 * One account in the list. `kinds`: the Alt watch evidence on it, empty when there's none.
 * @typedef {{ id: number; username: string; created_at: string; last_seen_at: string | null; state: "banned" | "suspended" | null; blocked: "admin" | "self" | null; kinds: AltKind[] }} PickerRow
 */

/**
 * "group": one Alt watch group. "leads": accounts with one kind of evidence. "alt": both of those,
 * while searching. "suspended", then "rest": everyone else.
 * @typedef {{ key: string; type: "group" | "alt" | "leads" | "suspended" | "rest"; kinds: AltKind[]; rows: PickerRow[] }} PickerSection
 */

const lower = (/** @type {string} */ value) => value.trim().toLowerCase();

/**
 * Typed or pasted text as names and ids. Commas, semicolons and new lines always separate; spaces do
 * too unless one of those is used, since a username can have a space in it.
 * @param {string} text
 * @returns {string[]}
 */
export function parseList(text) {
  const pieces = /[\n,;]/.test(text) ? text.split(/[\n,;]+/) : text.split(/\s+/);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const piece of pieces) {
    const entry = piece.trim().replace(/\s+/g, " ");
    if (!entry || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    out.push(entry);
  }
  return out;
}

/**
 * Whether text is several accounts rather than one search: it has a separator, or it's all ids.
 * Names split by spaces only could be one username, so those stay a search.
 * @param {string} text
 */
export function isList(text) {
  if (/[\n,;]/.test(text.trim())) return true;
  const pieces = text.trim().split(/\s+/);
  return pieces.length > 1 && pieces.every((piece) => /^#?\d+$/.test(piece));
}

const samePick = (/** @type {Pick} */ a, /** @type {Pick} */ b) => (a.id !== null && b.id !== null ? a.id === b.id : lower(a.label) === lower(b.label));

/**
 * The picks with `added` on the end. No account twice: one the list knows replaces the same name typed by hand.
 * @param {Pick[]} picks
 * @param {Pick[]} added
 * @returns {Pick[]}
 */
export function addPicks(picks, added) {
  const out = [...picks];
  for (const pick of added) {
    const at = out.findIndex((entry) => samePick(entry, pick));
    if (at < 0) out.push(pick);
    else if (out[at].id === null && pick.id !== null) out[at] = pick;
  }
  return out;
}

/**
 * Typed entries as picks: matched to an account already on screen where one fits (an id, or the exact
 * name), else kept as typed for the API to match when the case loads.
 * @param {string[]} entries
 * @param {{ id: number; username: string }[]} known
 * @returns {Pick[]}
 */
export function picksFrom(entries, known) {
  const byId = new Map(known.map((row) => [row.id, row.username]));
  const byName = new Map(known.map((row) => [lower(row.username), row]));
  return entries.map((entry) => {
    const number = /^#?(\d{1,15})$/.exec(entry)?.[1];
    if (number) {
      const id = Number(number);
      return { id, label: byId.get(id) ?? `#${id}` };
    }
    const name = entry.replace(/^@/, "");
    const row = byName.get(lower(name));
    return row ? { id: row.id, label: row.username } : { id: null, label: name };
  });
}

/**
 * The picks as POST /enforcement/case takes them: "#12" for an account, else the name as typed.
 * @param {Pick[]} picks
 * @returns {string[]}
 */
export const pickEntries = (picks) => picks.map((pick) => (pick.id === null ? pick.label : `#${pick.id}`));

/**
 * Whether the picks and the loaded case are different accounts, so what's on screen isn't what's picked.
 * @param {Pick[]} picks
 * @param {number[]} caseIds
 * @returns {boolean}
 */
export function picksDiffer(picks, caseIds) {
  const ids = new Set(picks.map((pick) => pick.id));
  return ids.has(null) || ids.size !== caseIds.length || caseIds.some((id) => !ids.has(id));
}

/**
 * The accounts to tick after a load: ones new to the case are ticked, and ones that were in it already
 * stay as the admin left them, so adding an account never ticks one they had unticked.
 * @param {number[]} actionable the new case's accounts that can be acted on
 * @param {number[]} previous every account in the case before
 * @param {Set<number>} ticked
 * @returns {Set<number>}
 */
export function carryTicks(actionable, previous, ticked) {
  const before = new Set(previous);
  return new Set(actionable.filter((id) => !before.has(id) || ticked.has(id)));
}

/**
 * The list, in order: Alt watch groups with someone still active, then Alt watch leads, then suspended
 * accounts, then everyone else. Each account once, at its first place. With a search, only matches,
 * and the Alt watch ones as one section.
 * @param {{ groups?: AltEntry[]; leads?: AltLead[]; suspended?: DirectoryUser[]; users?: DirectoryUser[]; q?: string; selfId?: string | null }} input
 * @returns {PickerSection[]}
 */
export function pickerSections({ groups = [], leads = [], suspended = [], users = [], q = "", selfId = null }) {
  const term = lower(q);
  // The directory is read fresh; Alt watch can be a minute behind on who's suspended.
  const directory = new Map([...users, ...suspended].map((user) => [user.id, user]));

  /** @param {AltAccount | DirectoryUser} account @returns {PickerRow["state"]} */
  const stateOf = (account) => {
    const user = directory.get(account.id);
    if (user) return user.suspension ? (user.suspension.permanent ? "banned" : "suspended") : null;
    return "suspended" in account && account.suspended ? "suspended" : null;
  };
  const active = (/** @type {AltAccount} */ account) => stateOf(account) === null;
  const matches = (/** @type {AltAccount | DirectoryUser} */ account) => !term || account.username.toLowerCase().includes(term) || String(account.id) === term.replace(/^#/, "");

  /** @type {Set<number>} */
  const seen = new Set();
  /**
   * The accounts not listed yet, as rows.
   * @param {(AltAccount | DirectoryUser)[]} accounts
   * @param {(id: number) => AltKind[]} [kindsOf]
   */
  const take = (accounts, kindsOf = () => []) => {
    /** @type {PickerRow[]} */
    const rows = [];
    for (const account of accounts) {
      if (seen.has(account.id) || !matches(account)) continue;
      seen.add(account.id);
      rows.push({
        id: account.id,
        username: account.username,
        created_at: account.created_at,
        last_seen_at: account.last_seen_at ?? null,
        state: stateOf(account),
        blocked: String(account.id) === selfId ? "self" : directory.get(account.id)?.is_admin ? "admin" : null,
        kinds: kindsOf(account.id),
      });
    }
    return rows;
  };

  const groupRows = groups
    .filter((group) => group.accounts.some(active))
    .map((group) => {
      const kinds = [...new Set(group.links.flatMap((link) => link.kinds))];
      return { key: `group-${group.accounts.map((account) => account.id).join("-")}`, kinds, rows: take(group.accounts, () => kinds) };
    });

  /** @type {Map<number, AltKind[]>} */
  const leadKinds = new Map();
  for (const lead of leads) {
    for (const account of lead.accounts) leadKinds.set(account.id, [...new Set([...(leadKinds.get(account.id) ?? []), lead.kind])]);
  }
  const leadRows = take(leads.flatMap((lead) => lead.accounts).filter(active), (id) => leadKinds.get(id) ?? []);

  // Alt watch accounts that are suspended already have nothing left to flag, so they go with the other suspended ones.
  const altSuspended = [...groups, ...leads].flatMap((entry) => entry.accounts).filter((account) => !active(account));
  const suspendedRows = take([...suspended, ...users.filter((user) => user.suspension), ...altSuspended]);

  /** @type {PickerSection[]} */
  const sections = [
    ...(term
      ? [{ key: "alt", type: /** @type {const} */ ("alt"), kinds: [], rows: [...groupRows.flatMap((group) => group.rows), ...leadRows] }]
      : [...groupRows.map((group) => ({ ...group, type: /** @type {const} */ ("group") })), { key: "leads", type: /** @type {const} */ ("leads"), kinds: [], rows: leadRows }]),
    { key: "suspended", type: "suspended", kinds: [], rows: suspendedRows },
    { key: "rest", type: "rest", kinds: [], rows: take(users) },
  ];
  return sections.filter((section) => section.rows.length > 0);
}

/**
 * What Enter adds for a search: the exact username or id, else the first account that isn't picked
 * and can be. Null: nothing to add.
 * @param {PickerSection[]} sections
 * @param {string} q
 * @param {Set<number>} picked
 * @returns {PickerRow | null}
 */
export function topRow(sections, q, picked) {
  const term = lower(q);
  if (!term) return null;
  const rows = sections.flatMap((section) => section.rows).filter((row) => !row.blocked);
  const exact = rows.find((row) => lower(row.username) === term || `#${row.id}` === term) ?? rows.find((row) => String(row.id) === term);
  return exact ?? rows.find((row) => !picked.has(row.id)) ?? null;
}
