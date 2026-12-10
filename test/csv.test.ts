import { describe, expect, it } from "vitest";
import { eventsToCsv, investorsToCsv, parseCsv } from "../src/csv.js";
import type { Investor, RegisterEvent } from "../src/registry.js";

describe("csv export", () => {
  it("round-trips investor notes containing commas, quotes, and newlines", () => {
    const investors: Investor[] = [
      {
        account: "GDYLLWVWRK4RHKQ7JRNVGXLPZK4OCZIGKDYAELW5WSIQP4GVCLD7OGNT",
        status: "approved",
        residency: "GB",
        updatedAt: "2026-12-08T10:00:00.000Z",
        note: 'KYC ref 42, "verified"\nline two',
      },
      {
        account: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        status: "pending",
        residency: "US",
        updatedAt: "2026-12-08T11:00:00.000Z",
      },
    ];
    const csv = investorsToCsv(investors);
    const rows = parseCsv(csv);
    expect(rows).toEqual([
      ["account", "status", "residency", "updatedAt", "note"],
      [
        "GDYLLWVWRK4RHKQ7JRNVGXLPZK4OCZIGKDYAELW5WSIQP4GVCLD7OGNT",
        "approved",
        "GB",
        "2026-12-08T10:00:00.000Z",
        'KYC ref 42, "verified"\nline two',
      ],
      [
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        "pending",
        "US",
        "2026-12-08T11:00:00.000Z",
        "",
      ],
    ]);
  });

  it("round-trips audit events containing commas, quotes, and CRLF", () => {
    const events: RegisterEvent[] = [
      {
        id: 7,
        at: "2026-12-08T12:00:00.000Z",
        account: "GDYLLWVWRK4RHKQ7JRNVGXLPZK4OCZIGKDYAELW5WSIQP4GVCLD7OGNT",
        action: "freeze",
        status: "rejected",
        residency: "GB",
        actor: "admin",
        note: 'Order #17, "urgent"\r\nsecond line',
      },
    ];
    const csv = eventsToCsv(events);
    const rows = parseCsv(csv);
    expect(rows).toEqual([
      ["id", "at", "account", "action", "status", "residency", "actor", "note"],
      [
        "7",
        "2026-12-08T12:00:00.000Z",
        "GDYLLWVWRK4RHKQ7JRNVGXLPZK4OCZIGKDYAELW5WSIQP4GVCLD7OGNT",
        "freeze",
        "rejected",
        "GB",
        "admin",
        'Order #17, "urgent"\r\nsecond line',
      ],
    ]);
  });
});
