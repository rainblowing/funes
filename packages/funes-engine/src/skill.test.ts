// RAI-359: the shipped agent skill (skills/funes/SKILL.md) documents only read op verbs and only flags
// the real CLI parses, so it cannot drift from the op registry.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ceiling } from "funes-core";
import { OP_COMMANDS } from "./cli-ops.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const text = readFileSync(join(ROOT, "skills", "funes", "SKILL.md"), "utf8");
const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)!;
const description = /^description: (.+)$/m.exec(front!)![1]!;
const READ = ceiling("home").filter((o) => o.readonly).map((o) => o.name);
const WRITE = ceiling("home").filter((o) => !o.readonly).map((o) => o.name);
const code = /```\n([\s\S]*?)```/.exec(body!)![1]!; // the one command block

test("frontmatter: name, and a description with WHAT and literal WHEN triggers, no forced-use wording", () => {
  expect(front).toMatch(/^name: funes$/m);
  expect(description).toMatch(/\bUse when\b/);
  expect(description).not.toMatch(/make sure|even if|always use|must use/i);
  expect(description.length).toBeLessThan(500);
});

test("every `funes <verb>` line is a read verb and uses only flags that verb parses", () => {
  const lines = code.split("\n").filter((l) => /^\s*funes [a-z_]+/.test(l));
  expect(lines.length).toBeGreaterThan(0); // the skill documents a subset of the read verbs, never a write verb
  for (const l of lines) {
    const verb = /funes ([a-z_]+)/.exec(l)![1]!;
    expect(READ).toContain(verb);
    const cmd = OP_COMMANDS.find((c) => c.verb === verb)!;
    for (const [, flag] of l.matchAll(/--([a-z-]+)/g)) expect(Object.keys(cmd.flags)).toContain(flag!);
  }
});

test("no write verb is mentioned as a command, and the exit codes are the CLI's", () => {
  for (const w of WRITE) expect(code).not.toMatch(new RegExp(`funes ${w}\\b`));
  for (const c of ["0", "1", "2", "3", "75"]) expect(body).toMatch(new RegExp(`\\| ${c} \\|`));
});
