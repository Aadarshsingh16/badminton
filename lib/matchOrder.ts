// lib/matchOrder.ts — Deterministic chronological ordering for tournaments and matches
// Single source of truth used by both Analytics (/history) and Player Profiles (/profiles)
// so Admin and Viewer always compute identical streaks and current form.

import { isSajalId } from "./store";

export const KNOWN_TOURNEY_ORDER = [
  "1ay64ld7mv2ai45f", // Oct 10 T1
  "pojz5ruumv2cgqtv", // Oct 10 T2
  "cvn6q9vimv3q3d9v", // Oct 11 T1
  "jmvuh9gsmv3rfkru", // Oct 11 T2
  "5h4w6113mv3sa2qu", // Oct 11 T3
  "pphuektzmvdq6x52", // Oct 18 T1
  "3prxyal7mvdsckif", // Oct 18 T2
];

export function isFinalMatch(m: any): boolean {
  if (!m) return false;
  return (
    !!m.isFinal ||
    m.round === -1 ||
    m.id === "de-gf" ||
    m.id === "de-gfr" ||
    m.bracket === "grand-final" ||
    m.bracket === "grand_final" ||
    m.bracketRound === "GF" ||
    m.shortform === "GF"
  );
}

export function getTournamentId(t: any): string {
  return String(t?.id || t?.tournamentId || "");
}

export function getTournamentDate(t: any): string {
  if (t?.date && typeof t.date === "string") return t.date;
  if (t?.createdAt) {
    const d = new Date(t.createdAt);
    if (!Number.isNaN(d.getTime())) return d.toISOString().split("T")[0];
  }
  return "";
}

export function getTournamentTimestamp(t: any): number {
  if (!t?.createdAt) return 0;
  if (typeof t.createdAt === "number" && Number.isFinite(t.createdAt)) return t.createdAt;
  const ms = new Date(t.createdAt).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Deterministic oldest -> newest comparator for tournaments.
 * Uses: date -> known early-history order -> createdAt timestamp -> id.
 * Never depends on localStorage insertion order or Firestore document ID order.
 */
export function compareTournamentsOldestFirst(a: any, b: any): number {
  const dateA = getTournamentDate(a);
  const dateB = getTournamentDate(b);
  if (dateA && dateB && dateA !== dateB) {
    return dateA.localeCompare(dateB);
  }

  const idA = getTournamentId(a);
  const idB = getTournamentId(b);
  const idxA = KNOWN_TOURNEY_ORDER.indexOf(idA);
  const idxB = KNOWN_TOURNEY_ORDER.indexOf(idB);
  if (idxA !== -1 && idxB !== -1) return idxA - idxB;
  if (idxA !== -1) return -1;
  if (idxB !== -1) return 1;

  const tsA = getTournamentTimestamp(a);
  const tsB = getTournamentTimestamp(b);
  if (tsA !== tsB) return tsA - tsB;

  return idA.localeCompare(idB);
}

function getDeStageRank(m: any): number {
  const br = String(m?.bracketRound || m?.bracket_round || "").toUpperCase();
  const id = String(m?.id || "").toLowerCase();
  if (br.startsWith("UQF") || id.startsWith("de-uq")) return 10;
  if (br.startsWith("Q-RR") || id.startsWith("de-q-rr")) return 20;
  if (br === "Q-DECIDER" || id === "de-q-decider") return 25;
  if (br.startsWith("US") || id.startsWith("de-us")) return 30;
  if (br === "LR1" || id === "de-lr1") return 40;
  if (br.startsWith("LR2") || id.startsWith("de-lr2")) return 50;
  if (br === "P78" || id === "de-p78") return 55;
  if (br === "UF" || id === "de-uf") return 60;
  if (br === "P56" || id === "de-p56") return 65;
  if (br === "LR3" || id === "de-lr3") return 70;
  if (br === "LF" || id === "de-lf") return 80;
  if (br === "GF" || id === "de-gf" || id === "de-gfr") return 90;
  return 50;
}

/**
 * Returns played matches in a single tournament sorted oldest -> newest:
 * - League / bracket matches first in fixture round order (and DE stage priority)
 * - Oct 11 (jmvuh9gsmv3rfkru) manual court-order override preserved for Akshat vs Sajal
 * - Final match strictly last (deduplicated between t.matches and t.final)
 */
export function sortTournamentMatchesOldestFirst(tournament: any): any[] {
  if (!tournament) return [];
  const tId = getTournamentId(tournament);
  const rawMatches: any[] = Array.isArray(tournament.matches) ? tournament.matches : [];

  const nonFinalIndexed = rawMatches
    .map((m, idx) => ({ m, idx }))
    .filter(({ m }) => m && m.played && !isFinalMatch(m));

  const getEffectiveRound = (m: any): number => {
    // Oct 11 Tournament 2 (jmvuh9gsmv3rfkru): Akshat vs Sajal was played first on court
    if (
      tId === "jmvuh9gsmv3rfkru" &&
      (m.id?.includes("akshat") || m.playerA === "akshat" || m.playerB === "akshat") &&
      (m.id?.includes("custom-1791717061642") ||
        m.id?.includes("sajal") ||
        isSajalId(m.playerA) ||
        isSajalId(m.playerB))
    ) {
      return -0.5;
    }
    return typeof m.round === "number" ? m.round : 0;
  };

  nonFinalIndexed.sort((a, b) => {
    const rA = getEffectiveRound(a.m);
    const rB = getEffectiveRound(b.m);
    if (rA !== rB) return rA - rB;

    const sA = getDeStageRank(a.m);
    const sB = getDeStageRank(b.m);
    if (sA !== sB) return sA - sB;

    return a.idx - b.idx;
  });

  const result = nonFinalIndexed.map(({ m }) => m);

  // Append final match strictly last (deduplicate between t.matches and t.final)
  const finalsInMatches = rawMatches.filter((m) => m && m.played && isFinalMatch(m));
  if (finalsInMatches.length > 0) {
    result.push(...finalsInMatches);
  } else if (tournament.final && tournament.final.played) {
    result.push(tournament.final);
  }

  return result;
}
