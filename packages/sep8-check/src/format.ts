import type { Report } from "./types.js";

const MARK = { pass: "PASS", fail: "FAIL", warn: "WARN", skip: "SKIP" } as const;

/** The report as plain text, one line per check and its detail below. */
export function format(r: Report): string {
  const lines = [
    `sep8-check: ${r.target.approvalServer}`,
    `asset ${r.target.asset}`,
    `baseline transfer ${r.target.sender} -> ${r.target.receiver}: ${r.baseline.status}${r.baseline.message ? ` (${r.baseline.message})` : ""}`,
    "",
  ];
  for (const c of r.results) {
    lines.push(`${MARK[c.verdict]}  ${c.title}  [${c.kind}]`, `      ${c.detail}`);
  }
  const n = (v: string) => r.results.filter((c) => c.verdict === v).length;
  lines.push("", `${n("pass")} passed, ${n("fail")} failed, ${n("warn")} warnings, ${n("skip")} skipped`);
  return lines.join("\n");
}
