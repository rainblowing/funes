// RAI-358: `funes utcp` prints a UTCP manual (EXPERIMENTAL, not part of the contract) generated from
// the op verbs (OP_COMMANDS). Field names follow universal-tool-calling-protocol/utcp-specification
// v1.0 (utcp_version "1.0.1"; docs/for-tool-providers.md, docs/protocols/cli.md): a manual is
// {utcp_version, manual_version, tools[]}; a tool is {name, description, inputs, outputs, tool_call_template};
// a cli call template is {call_template_type: "cli", commands: [{command}]} with
// UTCP_ARG_<name>_UTCP_END placeholders. No vault, URL or token is written: the command runs in the cwd.
import { ceiling } from "funes-core";
import { FUNES_VERSION } from "funes-core/internal";
import { OP_COMMANDS } from "./cli-ops.ts";

const placeholder = (k: string) => `UTCP_ARG_${k}_UTCP_END`;

// Safe only with @utcp/cli >= 1.1.1 / utcp-cli >= 1.1.3: they run `bash -c` and replace each placeholder with a quoted
// env-var reference, so one placeholder is one argv word. The positional goes after `--` so a value that starts
// with `-` is data, never a funes flag.
export function utcpManual() {
  const ops = new Map(ceiling("home").map((e) => [e.name, e]));
  return {
    utcp_version: "1.0.1",
    manual_version: FUNES_VERSION,
    description: "EXPERIMENTAL funes op verbs as cli tools. Requires @utcp/cli >= 1.1.1 or utcp-cli >= 1.1.3 (older clients paste values unquoted into a shell). Not part of the funes contract.",
    tools: OP_COMMANDS.map((cmd) => {
      const e = ops.get(cmd.op)!;
      const required = new Set(e.inputSchema.required ?? []);
      // shortcut: <limit>, <when to upgrade> — only the positional and the required flags are templated (UTCP has no optional placeholder); upgrade when a client can omit one.
      const flags = Object.entries(cmd.args).filter(([flag, k]) => required.has(k) && k !== cmd.positional && cmd.kinds[flag] !== "boolean");
      const carried = [...(cmd.positional ? [cmd.positional] : []), ...flags.map(([, k]) => k)];
      const words = ["funes", cmd.verb, ...flags.flatMap(([flag, k]) => [`--${flag}`, placeholder(k)]), "--json", ...(cmd.positional ? ["--", placeholder(cmd.positional)] : [])];
      return {
        name: cmd.op,
        description: e.description,
        inputs: { type: "object", properties: Object.fromEntries(carried.map((k) => [k, e.inputSchema.properties[k]])), required: carried },
        outputs: { type: "object", description: "the op's JSON answer, as `--json` prints it" },
        tool_call_template: { call_template_type: "cli", commands: [{ command: words.join(" ") }] },
      };
    }),
  };
}
