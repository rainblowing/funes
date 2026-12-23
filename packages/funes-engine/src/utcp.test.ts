// RAI-358: `funes utcp` — the manual is generated from the op registry and every template names a verb
// and flags the CLI accepts. The recall case loads the E5 model, so it skips when the model cache is absent.
import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ceiling } from "funes-core";
import { parse } from "./cli-parse.ts";
import { OP_COMMANDS } from "./cli-ops.ts";

const CLI = join(import.meta.dir, "cli.ts");
const REPO = resolve(import.meta.dir, "..", "..", "..");
const tmp: string[] = [];
afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

async function funes(args: string[], home: string, cwd = REPO) {
  const proc = Bun.spawn(["bun", CLI, ...args], { cwd, env: { ...process.env, FUNES_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}
const newHome = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "funes-utcp-"))); tmp.push(d); return d; };

interface Tool { name: string; description: string; inputs: unknown; tool_call_template: { call_template_type: string; commands: { command: string }[] } }
const manualOf = async () => {
  const r = await funes(["utcp"], newHome());
  expect(r.code).toBe(0);
  return JSON.parse(r.out) as { utcp_version: string; manual_version: string; tools: Tool[] };
};

test("utcp: one tool per home-ceiling op, with the op's description and input schema, and no secret or host", async () => {
  const m = await manualOf();
  // @utcp/sdk parses a manual with a strict schema: one more top-level key and the client loads no tool (RAI-369).
  expect(Object.keys(m).sort()).toEqual(["manual_version", "tools", "utcp_version"]);
  const ops = ceiling("home");
  expect(m.tools.map((t) => t.name)).toEqual(ops.map((o) => o.name));
  expect(m.tools).toHaveLength(11);
  for (const [i, t] of m.tools.entries()) {
    expect(t.description).toBe(ops[i]!.description);
  }
  const text = JSON.stringify(m);
  expect(text).not.toMatch(/https?:|token|Bearer|--vault|--url/i);
  expect(text).not.toContain(homedir());
});

const NONCE = "abc123";
const VALUES = ["two words", "a; echo pwned", "$(echo pwned)", "`echo pwned`", "--url=http://127.0.0.1:9999/mcp", "-x", "it's \"q\"", "*"];
/** Emulates the CURRENT official UTCP cli executors (@utcp/cli >= 1.1.1, utcp-cli >= 1.1.3): each placeholder becomes a
 *  quoted env-var reference and the command runs under `bash -c` with the values in the environment. `funes` is a stub that prints its argv. */
async function argvOf(command: string, values: Record<string, string>) {
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  const sub = command.replace(/UTCP_ARG_(.+?)_UTCP_END/g, (_, k: string) => { env[`__UTCP_ARG_${NONCE}_${k}`] = values[k]!; return `"$__UTCP_ARG_${NONCE}_${k}"`; });
  const proc = Bun.spawn(["bash", "-c", `funes() { printf '%s\\0' "$@"; }; ${sub}`], { env, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out.split("\0").slice(0, -1);
}

test("utcp: each cli template parses as its verb, and inputs describe exactly the arguments the template carries", async () => {
  for (const t of (await manualOf()).tools) {
    expect(t.tool_call_template.call_template_type).toBe("cli");
    const [{ command }] = t.tool_call_template.commands as [{ command: string }];
    const names = [...command.matchAll(/UTCP_ARG_(.+?)_UTCP_END/g)].map((m) => m[1]!);
    expect(Object.keys((t.inputs as { properties: object }).properties).sort()).toEqual([...names].sort());
    const argv = await argvOf(command, Object.fromEntries(names.map((n) => [n, "x"])));
    expect(argv.slice(0, 1)).toEqual([t.name]);
    expect(argv.at(-1) === "--json" || argv.at(-2) === "--").toBe(true);
    expect(parse(argv, OP_COMMANDS).kind).toBe("run");
  }
});

test("utcp: hostile values (spaces, ;, $(), backticks, a leading -) arrive as one positional word of the recall verb", async () => {
  const tool = (await manualOf()).tools.find((t) => t.name === "recall")!;
  const command = tool.tool_call_template.commands[0]!.command;
  for (const v of VALUES) {
    const argv = await argvOf(command, { query: v });
    const p = parse(argv, OP_COMMANDS);
    if (p.kind !== "run") throw new Error(`${JSON.stringify(v)} -> ${JSON.stringify(p)}`);
    expect(p.positionals).toEqual([v]);
    expect(p.values.url).toBeUndefined();
  }
});

const MODELS = join(homedir(), ".funes", "models");
test.skipIf(!existsSync(MODELS))("utcp: the recall template run end to end gives the op verb's JSON (skipped: E5 model cache absent)", async () => {
  const home = newHome(), vault = newHome();
  symlinkSync(MODELS, join(home, "models"));
  writeFileSync(join(vault, "note.md"), "---\ntitle: Bread\n---\nsourdough starter feeding schedule\n");
  expect((await funes(["reindex", "--vault", vault], home)).code).toBe(0);
  const tool = (await manualOf()).tools.find((t) => t.name === "recall")!;
  const command = tool.tool_call_template.commands[0]!.command.replace("UTCP_ARG_query_UTCP_END", `"$__UTCP_ARG_${NONCE}_query"`);
  const proc = Bun.spawn(["bash", "-c", command.replace(/^funes/, `bun ${CLI}`)], { cwd: vault, env: { ...process.env, FUNES_HOME: home, [`__UTCP_ARG_${NONCE}_query`]: "sourdough" }, stdout: "pipe", stderr: "pipe" });
  const viaTemplate = await new Response(proc.stdout).text();
  const code = await proc.exited, errText = await new Response(proc.stderr).text();
  expect([code, errText]).toEqual([0, ""]);
  const direct = await funes(["recall", "--json", "--vault", vault, "--", "sourdough"], home);
  expect(JSON.parse(viaTemplate).results[0].id).toBe("note");
  // the whole answer, no field excluded: recall's JSON is deterministic for a fixed index.
  expect(JSON.parse(viaTemplate)).toEqual(JSON.parse(direct.out));
}, 120_000);
