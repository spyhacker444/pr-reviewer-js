/**
 * Simple PR reviewer:
 * - Reads PR number from GITHUB_EVENT_PATH
 * - Fetches list of changed files for the PR
 * - Runs ESLint on JS/TS files changed
 * - Performs simple heuristics on file contents
 * - Generates a textual review and posts as PR comment
 *
 * No external AI is used. Easy to read and extend.
 */

import fs from "fs";
import path from "path";
import { Octokit } from "@octokit/rest";
import { ESLint } from "eslint";
import { parsePatch } from "diff";

const GITHUB_EVENT_PATH = process.env.GITHUB_EVENT_PATH;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY; // owner/repo

if (!GITHUB_EVENT_PATH || !GITHUB_TOKEN || !REPO) {
  console.error("Missing required environment variables. Exiting.");
  process.exit(1);
}

async function loadEvent() {
  const raw = fs.readFileSync(GITHUB_EVENT_PATH, "utf8");
  return JSON.parse(raw);
}

function shortExplain(changeSummary) {
  // Simple one-liner explanation generator for diff summary
  return `This PR changes ${changeSummary.files} file(s) with ${changeSummary.insertions} insertion(s) and ${changeSummary.deletions} deletion(s).`;
}

function analyzeTextHeuristics(filename, content) {
  const issues = [];

  // 1) console.log usage (common accidental leftover)
  const consoleLogMatches = [...content.matchAll(/\bconsole\.log\s*\(/g)];
  if (consoleLogMatches.length > 0) {
    issues.push({
      type: "debug-statement",
      message: `Found ${consoleLogMatches.length} console.log statements in ${filename}. Consider removing debug logs.`,
    });
  }

  // 2) TODO comments
  const todoMatches = [...content.matchAll(/\bTODO\b/gi)];
  if (todoMatches.length > 0) {
    issues.push({
      type: "todo",
      message: `Found ${todoMatches.length} TODO comment(s) in ${filename}. Consider resolving or creating a follow-up issue.`,
    });
  }

  // 3) long functions (very naive: function lines > 120)
  const functionBlocks = content.split(/\nfunction\s+|\nconst\s+\w+\s*=\s*\(.*\)\s*=>/);
  if (content.split("\n").length > 400) {
    issues.push({
      type: "large-file",
      message: `${filename} is large (>400 lines). Consider splitting for readability.`,
    });
  }

  // 4) async function missing try/catch (very naive)
  const asyncFns = [...content.matchAll(/async function|async\s*\(.*\)\s*=>/g)];
  if (asyncFns.length > 0) {
    // quick check if try exists in file
    if (!/try\s*\{/.test(content)) {
      issues.push({
        type: "async-error-handling",
        message: `File ${filename} contains async functions but no try/catch blocks detected — ensure errors are handled.`,
      });
    }
  }

  return issues;
}

async function run() {
  try {
    const event = await loadEvent();
    const pull_number = event.number || event.pull_request?.number;
    if (!pull_number) {
      console.log("No PR number found in event. Exiting.");
      return;
    }

    const [owner, repo] = REPO.split("/");

    const octokit = new Octokit({ auth: GITHUB_TOKEN });

    // Fetch list of changed files for the PR
    const filesResp = await octokit.pulls.listFiles({
      owner,
      repo,
      pull_number,
      per_page: 250,
    });

    const changedFiles = filesResp.data.map((f) => ({
      filename: f.filename,
      status: f.status,
      changes: f.changes,
      patch: f.patch || "",
    }));

    // Build a small summary
    const totalFiles = changedFiles.length;
    let insertions = 0, deletions = 0;
    changedFiles.forEach(f => {
      // patch parsing to estimate inserted/deleted lines if patch present
      const patch = f.patch || "";
      const lines = patch.split("\n");
      lines.forEach(l => {
        if (l.startsWith("+") && !l.startsWith("+++")) insertions++;
        if (l.startsWith("-") && !l.startsWith("---")) deletions++;
      });
    });

    const summary = { files: totalFiles, insertions, deletions };

    // Prepare ESLint
    const eslint = new ESLint({ useEslintrc: true, cwd: process.cwd() });

    const fileReviews = [];

    for (const f of changedFiles) {
      // Only analyze files we can read from workspace (action checked out repo)
      const fullPath = path.join(process.cwd(), f.filename);
      let content = "";
      try {
        content = fs.readFileSync(fullPath, "utf8");
      } catch (err) {
        // file might be deleted or binary
        content = null;
      }

      const fileEntry = { filename: f.filename, issues: [] };

      if (content) {
        // Run heuristics
        const heuristics = analyzeTextHeuristics(f.filename, content);
        fileEntry.issues.push(...heuristics);

        // If JS/TS file, run ESLint programmatically
        if (/\.(js|jsx|ts|tsx)$/.test(f.filename)) {
          try {
            const results = await eslint.lintText(content, { filePath: fullPath });
            // collect messages
            const messages = results[0].messages || [];
            messages.forEach(m => {
              fileEntry.issues.push({
                type: "eslint",
                ruleId: m.ruleId,
                severity: m.severity,
                line: m.line,
                column: m.column,
                message: m.message
              });
            });
          } catch (e) {
            fileEntry.issues.push({
              type: "eslint-error",
              message: `ESLint failed for ${f.filename}: ${e.message}`
            });
          }
        }
      } else {
        fileEntry.issues.push({
          type: "file-unreadable",
          message: `Cannot read ${f.filename} in workspace (it might be deleted or binary).`
        });
      }

      fileReviews.push(fileEntry);
    }

    // Build human readable review
    const explanation = shortExplain(summary);

    function formatIssue(i) {
      if (i.type === "eslint") {
        return `- ESLint [${i.ruleId}] (severity ${i.severity}) at line ${i.line}:${i.column} — ${i.message}`;
      }
      return `- ${i.message}`;
    }

    let reviewText = `### 🧠 Automated Code Review\n\n**Summary:**\n${explanation}\n\n---\n\n**Per-file analysis:**\n`;

    for (const fr of fileReviews) {
      reviewText += `\n**${fr.filename}**\n`;
      if (fr.issues.length === 0) {
        reviewText += `- No issues found by heuristics/ESLint.\n`;
      } else {
        fr.issues.forEach(i => {
          reviewText += `${formatIssue(i)}\n`;
        });
      }
    }

    // Add final suggestions
    reviewText += `\n---\n**Suggestions:**\n`;
    reviewText += `1. Remove debug logs (console.log) before merging.\n`;
    reviewText += `2. Fix ESLint errors/warnings shown above; follow the rule descriptions.\n`;
    reviewText += `3. Add try/catch or proper error handling around async operations.\n`;
    reviewText += `4. For large files, split into smaller modules for readability.\n`;
    reviewText += `\n_This review was generated automatically by an ESLint + heuristic reviewer. You can extend the checks in src/review.js._\n`;

    // Post comment to PR
    await octokit.issues.createComment({
      owner,
      repo,
      issue_number: pull_number,
      body: reviewText
    });

    console.log("Review posted to PR #" + pull_number);
  } catch (err) {
    console.error("Error running reviewer:", err);
    process.exit(1);
  }
}

run();
