import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Point an omp at a local OpenAI chat-completions mock as provider
 * `mocklocal`, model `mock-1` (hankweave spells it `pi/mocklocal/mock-1`),
 * priced at $1/$2 per million input/output tokens.
 *
 * The models.yml goes in the agent folder omp itself reports
 * (`omp config path`) under `env` with HOME set to `home`: pass the
 * environment omp will run with, since a profile variable (`OMP_PROFILE`),
 * `PI_CODING_AGENT_DIR`, or a build's own profile (Langton's omp uses
 * `~/.omp/profiles/langton/agent`, public omp `~/.omp/agent`) moves the
 * folder. A folder outside `sandbox` (default: `home`) is refused, never
 * written: it would be a real omp's config. Run omp with the same HOME
 * (directly, or as hankweave's `HANKWEAVE_HOME` overlay) to see the mock.
 */
export function writeOmpMockModels(
  bin: string,
  home: string,
  baseUrl: string,
  { env = process.env, sandbox = home }: { env?: NodeJS.ProcessEnv; sandbox?: string } = {},
): void {
  fs.mkdirSync(home, { recursive: true });
  const asked = spawnSync(bin, ["config", "path"], {
    env: { ...env, HOME: home },
    encoding: "utf-8",
  });
  const agentDir = asked.stdout.trim().split("\n").at(-1) ?? "";
  if (asked.status !== 0 || !path.isAbsolute(agentDir)) {
    throw new Error(`omp config path failed (${bin}): ${asked.stderr || asked.stdout}`);
  }
  // Either spelling of the sandbox (macOS reports /var as /private/var once resolved).
  const roots = [path.resolve(sandbox), fs.realpathSync(sandbox)];
  if (!roots.some((root) => path.resolve(agentDir).startsWith(root + path.sep))) {
    throw new Error(
      `omp keeps its agent folder at ${agentDir}, outside the test's ${sandbox}: an inherited ` +
        "variable (PI_CODING_AGENT_DIR, OMP_PROFILE) points it at a real config. Unset it.",
    );
  }
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "models.yml"),
    [
      "providers:",
      "  mocklocal:",
      `    baseUrl: ${baseUrl}`,
      "    api: openai-completions",
      "    apiKey: test-key-never-checked",
      "    models:",
      "      - id: mock-1",
      "        name: Mock",
      "        contextWindow: 128000",
      "        maxTokens: 4096",
      "        cost: {input: 1, output: 2, cacheRead: 0, cacheWrite: 0}",
      "",
    ].join("\n"),
  );
}
