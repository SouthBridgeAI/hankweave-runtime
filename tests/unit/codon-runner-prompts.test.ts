import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ExecutionLayout } from "../../server/execution-layout.js";
import { SessionId } from "../../server/types/branded-types.js";
import { toPosix } from "../../server/utils.js";
import { jsonl, sdkLog, useCodonRunnerSuite } from "../utils/codon-runner-test-harness.js";

describe("CodonRunner prompt preparation", () => {
  const suite = useCodonRunnerSuite("prompts");

  function writePrompt(name: string, text: string): string {
    const file = path.join(suite.tempDir, name);
    fs.writeFileSync(file, text);
    // Hank refs only accept "/" separators, so keep the relative path posix on Windows.
    return toPosix(path.relative(process.cwd(), file));
  }

  test("prepares file prompts and exposes first-file metadata before spawn", async () => {
    const first = writePrompt(
      "first.md",
      "---\nname: First\ntags: [one, two]\n---\n<!-- hidden -->\nRoot <%AGENT_ROOT%>; project <%PROJECT_DIR%>",
    );
    const second = writePrompt(
      "second.md",
      "---\nname: Second\n---\nExecution <%EXECUTION_DIR%>; data <%DATA_DIR%>",
    );
    const system = writePrompt("system.md", "<!-- private -->\nSystem <%DATA_DIR%>");
    const h = await suite.makeRunner({
      codon: { promptText: undefined, promptFile: [first, second], appendSystemPromptFile: system },
      runner: { globalSystemPrompt: "Global <%AGENT_ROOT%><!-- note -->" },
    });
    const metadata = { name: "First", tags: ["one", "two"] };
    const spawn = spyOn(h.internals.processManager, "spawn").mockImplementation(async () => {
      expect(h.runner.getPromptFrontmatter()).toEqual(metadata);
      return h.logPath;
    });
    await h.runner.run();
    const root = suite.tempDir;
    const data = new ExecutionLayout(root).dataPathInExecutionDir;
    expect(spawn.mock.calls[0]?.[2]).toEqual({
      prompt: `Root ${root}; project ${root}\n\nExecution ${root}; data ${data}`,
      systemPrompt: `Global ${root}\nSystem ${data}`,
      isExtension: false,
    });
  });

  test("keeps inline and system frontmatter literal while processing variables and comments", async () => {
    const h = await suite.makeRunner({
      codon: {
        promptText: "---\nname: Inline\n---\n<!-- hide -->\n<%AGENT_ROOT%>",
        appendSystemPromptText: "---\nname: System\n---\n<!-- hide -->\n<%PROJECT_DIR%>",
      },
    });
    const spawn = spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
    await h.runner.run();
    expect(spawn.mock.calls[0]?.[2]).toEqual({
      prompt: `---\nname: Inline\n---\n${suite.tempDir}`,
      systemPrompt: `---\nname: System\n---\n${suite.tempDir}`,
      isExtension: false,
    });
    expect(h.runner.getPromptFrontmatter()).toBeUndefined();
  });

  test("extensions retain metadata, skip rereading user files, and rebuild system prompts", async () => {
    const first = writePrompt("first.md", "---\nname: Original\n---\nStart");
    const system = writePrompt("system.md", "Before");
    const h = await suite.makeRunner({
      codon: { promptText: undefined, promptFile: first, appendSystemPromptFile: system },
    });
    const spawn = spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
    await h.runner.run();
    fs.unlinkSync(first);
    fs.writeFileSync(system, "After <%AGENT_ROOT%><!-- hide -->");
    const sessionId = SessionId("original-session");
    await h.internals.runExtension(sessionId, "<!-- hide -->\nContinue <%DATA_DIR%>");
    expect(spawn.mock.calls[1]?.[1]).toBe(sessionId);
    expect(spawn.mock.calls[1]?.[2]).toEqual({
      prompt: `Continue ${new ExecutionLayout(suite.tempDir).dataPathInExecutionDir}`,
      systemPrompt: `After ${suite.tempDir}`,
      isExtension: true,
    });
    expect(h.runner.getPromptFrontmatter()).toEqual({ name: "Original" });
  });

  test("does not inherit metadata from a later file or a previous run", async () => {
    const first = writePrompt("first.md", "---\nname: Original\n---\nStart");
    const second = writePrompt("second.md", "---\nname: Later\n---\nMore");
    const h = await suite.makeRunner({
      codon: { promptText: undefined, promptFile: [first, second] },
    });
    spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
    await h.runner.run();
    expect(h.runner.getPromptFrontmatter()).toEqual({ name: "Original" });
    fs.writeFileSync(first, "No metadata");
    await h.runner.run();
    expect(h.runner.getPromptFrontmatter()).toBeUndefined();
  });

  for (const field of ["promptFile", "appendSystemPromptFile"] as const) {
    test(`missing ${field} rejects preparation before spawning`, async () => {
      const missing = toPosix(path.relative(process.cwd(), path.join(suite.tempDir, "missing.md")));
      const h = await suite.makeRunner({
        codon: {
          ...(field === "promptFile" ? { promptText: undefined } : {}),
          [field]: missing,
        },
      });
      const spawn = spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
      await expect(h.runner.run()).rejects.toThrow("ENOENT");
      expect(spawn).not.toHaveBeenCalled();
    });
  }

  test("invalid frontmatter rejects preparation before spawning", async () => {
    const file = writePrompt("invalid.md", "---\nunknown: rejected\n---\nStart");
    const h = await suite.makeRunner({ codon: { promptText: undefined, promptFile: file } });
    const spawn = spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
    await expect(h.runner.run()).rejects.toThrow("Unknown frontmatter field");
    expect(spawn).not.toHaveBeenCalled();
  });

  test("system-prompt preparation failure during automatic extension emits a runner error", async () => {
    const system = writePrompt("system.md", "Before");
    const h = await suite.makeRunner({
      codon: { appendSystemPromptFile: system },
      log: jsonl(sdkLog.init(), sdkLog.successResult("Done")),
      runner: {
        extensionConfig: { exhaustWithPrompt: "Continue", maxExtensions: 1 },
        shouldInterrupt: () => false,
        onExtension: () => fs.unlinkSync(system),
      },
    });
    const spawn = spyOn(h.internals.processManager, "spawn").mockResolvedValue(h.logPath);
    await h.runner.run();
    await h.deliverMessages();
    const error = new Promise<Error>((resolve) => h.runner.on("error", resolve));
    h.internals.processManager.emitExit(0);
    expect((await error).message).toContain("ENOENT");
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(h.events.exits).toEqual([]);
    expect(h.events.codonFailures).toEqual([]);
  });
});
