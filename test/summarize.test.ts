import { describe, expect, it } from "vitest";
import {
  MAX_SUMMARY_LENGTH,
  detailFromToolCall,
  formatToolStartName,
  summarizeAgyToolCall,
  truncateText,
} from "../src/even/summarize.js";

describe("smart tool summarization", () => {
  it("truncates on clean word boundaries without trailing punctuation", () => {
    const text = "Verify new container image, npm 0.1.1 status, and GitHub CI workflow results";
    const clipped = truncateText(text, 50);
    expect(clipped.length).toBeLessThanOrEqual(50);
    expect(clipped).toBe("Verify new container image, npm 0.1.1 status...");
    expect(clipped).not.toMatch(/,\.\.\.$/);
  });

  it("keeps full workflow descriptions up to 160 characters without premature truncation", () => {
    const desc = "Verify new container image, npm 0.1.1 status, and GitHub CI";
    const summary = summarizeAgyToolCall("run_workflow", undefined, "Run run_workflow", {
      Description: desc,
    });
    const startName = formatToolStartName("run_workflow", undefined, "Run run_workflow", {
      Description: desc,
    });
    expect(summary).toBe(`Workflow: ${desc}`);
    expect(startName).toBe(`Workflow: ${desc}`);
    expect(summary.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH);
  });

  it("enforces the 160-character cap across long tool inputs", () => {
    const veryLong = "Check " + "component ".repeat(40) + "health";
    const wf = summarizeAgyToolCall("run_workflow", undefined, null, { Description: veryLong });
    const bash = summarizeAgyToolCall("run_command", "execute", null, { CommandLine: veryLong });
    const grep = summarizeAgyToolCall("grep_search", "search", null, { Query: veryLong });

    for (const s of [wf, bash, grep]) {
      expect(s.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH);
      expect(s).toContain("...");
    }
  });

  it("skips boilerplate lines when summarizing an undescribed inline workflow script", () => {
    const script = [
      "import subprocess, sys",
      "for cmd in [",
      '    "docker ps --filter name=even",',
      '    "npm view even-terminal-agy version",',
      "]:",
      "    subprocess.run(cmd, shell=True)",
    ].join("\n");

    const summary = summarizeAgyToolCall("run_workflow", undefined, "Run run_workflow", {
      Script: script,
    });
    expect(summary).toBe('Workflow: "docker ps --filter name=even",');

    const detail = detailFromToolCall("Run run_workflow", {
      Cwd: "/home/user/even-terminal-agy",
      Description: "Check container and npm status",
      Script: script,
    });
    expect(detail).toContain("Check container and npm status");
    expect(detail).toContain("cwd: /home/user/even-terminal-agy");
    expect(detail).toContain("docker ps --filter name=even");
    expect(detail).toContain("npm view even-terminal-agy version");
  });
});
