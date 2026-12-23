import type { ScanResult } from "@ftd/shared";

/**
 * Colorized scan report for the terminal. ANSI colors are stripped when the
 * output is not a TTY or NO_COLOR/CI is set, so piped output stays readable.
 */

const enabled = process.stdout.isTTY && !process.env.NO_COLOR && !process.env.CI;

function paint(code: string, text: string): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const color = {
  bold: (t: string) => paint("1", t),
  dim: (t: string) => paint("2", t),
  red: (t: string) => paint("31", t),
  yellow: (t: string) => paint("33", t),
  green: (t: string) => paint("32", t),
  cyan: (t: string) => paint("36", t),
};

const SEVERITY_COLOR: Record<string, (t: string) => string> = {
  critical: color.red,
  warning: color.yellow,
  ok: color.green,
};

/** Prints the checklist report and returns the number of problems found. */
export function printReport(result: ScanResult, target: string): number {
  const tone = result.score >= 80 ? color.green : result.score >= 50 ? color.yellow : color.red;
  console.log();
  console.log(`${color.bold("FTD scan")} ${color.dim(target)}`);
  console.log(`${tone(`${result.score}/100`)} ${color.dim(`(${result.items.filter((i) => i.severity === "critical").length} critical, ${result.items.filter((i) => i.severity === "warning").length} warning(s))`)}`);
  console.log();
  for (const item of result.items) {
    const colorize = SEVERITY_COLOR[item.severity] ?? color.dim;
    const mark = colorize(item.severity === "ok" ? "PASS" : item.severity.toUpperCase());
    console.log(`${mark.padEnd(12)} ${color.bold(item.title)}${item.autoFixable ? color.cyan("  [auto-fixable: ftd fix]") : ""}`);
    console.log(`${color.dim(" ".repeat(12))} ${item.finding}`);
    if (item.severity !== "ok" && item.fixSnippet) {
      console.log(color.dim("  fix:"));
      for (const line of item.fixSnippet.split("\n").slice(0, 6)) console.log(`    ${line}`);
    }
    console.log();
  }
  return result.items.filter((i) => i.severity !== "ok").length;
}
