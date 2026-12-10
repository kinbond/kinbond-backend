// RFC 4180 CSV serialization and parsing for register and audit-log exports.
import type { Investor, RegisterEvent } from "./registry.js";

export function csvCell(value: string | number | undefined | null): string {
  const s = value === undefined || value === null ? "" : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function toCsv(headers: readonly string[], rows: readonly (string | number | undefined | null)[][]): string {
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(row.map(csvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export function investorsToCsv(investors: readonly Investor[]): string {
  return toCsv(
    ["account", "status", "residency", "updatedAt", "note"],
    investors.map((r) => [r.account, r.status, r.residency, r.updatedAt, r.note ?? ""]),
  );
}

export function eventsToCsv(events: readonly RegisterEvent[]): string {
  return toCsv(
    ["id", "at", "account", "action", "status", "residency", "actor", "note"],
    events.map((e) => [e.id, e.at, e.account, e.action, e.status, e.residency, e.actor, e.note ?? ""]),
  );
}

/** RFC 4180 CSV parser (handles quoted commas, escaped quotes, and embedded newlines). */
export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
