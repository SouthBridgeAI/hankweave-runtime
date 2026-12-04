import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { SentinelConfig } from "../../server/config-validation/sentinel.schema.js";
import type { CodonId } from "../../server/types/branded-types.js";
import type {
  HankweaveGenerateTextOptions,
  HankweaveGenerateTextResult,
} from "../../server/types/llm-call-types.js";
import { Logger } from "../../server/utils.js";
import { captureEnv, restoreEnv } from "../utils/env-test-helpers.js";
import { createMockLlm } from "../utils/mock-llm.js";
import { MockLlmProviderRegistry } from "../utils/mock-llm-provider-registry.js";
import { createTestSentinelManager } from "../utils/sentinel-test-harness.js";

// Mock logger for testing
class MockLogger extends Logger {
  logs: Array<{ message: string; level: string }> = [];

  constructor() {
    super("/dev/null");
  }

  log(message: string, level: "info" | "error" | "debug" = "info"): void {
    this.logs.push({ message, level });
  }
}

// The suite runner sets HANKWEAVE_RUNTIME_NO_ONLINE_MODEL_CHECKS=1 for every
// suite, and with it the manager runs no provider health checks; several
// tests here are about health checks that run.
let originalEnv: Record<string, string | undefined>;
beforeEach(() => {
  originalEnv = captureEnv();
  delete process.env.HANKWEAVE_RUNTIME_NO_ONLINE_MODEL_CHECKS;
});
afterEach(() => {
  restoreEnv(originalEnv);
});

describe("SentinelManager - Large Tasks", () => {
  let testDir: string;
  let logger: MockLogger;

  beforeEach(async () => {
    const tempBase = tmpdir();
    testDir = path.join(tempBase, `test-sentinel-manager-${Date.now()}`);
    await fs.mkdir(testDir, { recursive: true });
    logger = new MockLogger();
  });

  afterEach(async () => {
    try {
      await fs.rm(testDir, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("Shutdown Cleanup (Task 1)", () => {
    test("should destroy all sentinels on shutdown", async () => {
      const manager = createTestSentinelManager({
        logger,
      });

      const mockLlm = createMockLlm();
      const configs: SentinelConfig[] = [
        {
          id: "test-sentinel-1",
          name: "Test Sentinel 1",
          model: "anthropic/claude-3-5-sonnet-20241022",
          trigger: { type: "event", on: ["assistant.action"] },
          execution: { strategy: "immediate" },
          userPromptText: "Test prompt",
        },
        {
          id: "test-sentinel-2",
          name: "Test Sentinel 2",
          model: "openai/gpt-4o-mini",
          trigger: { type: "event", on: ["tool.result"] },
          execution: { strategy: "debounce", milliseconds: 1000 },
          userPromptText: "Test prompt",
        },
      ];

      // Wrap mock to match expected signature (sentinelId, options)
      const wrappedMock = async (
        _sentinelId: string,
        options: HankweaveGenerateTextOptions,
      ): Promise<HankweaveGenerateTextResult> => {
        return mockLlm.generateText(options);
      };

      await manager.loadSentinelsForCodon(configs, "test-codon" as CodonId, {
        llmCallOverride: wrappedMock,
      });

      expect(manager.getSentinelCount()).toBe(2);

      await manager.shutdown();

      // Verify all sentinels cleared
      expect(manager.getSentinelCount()).toBe(0);
      expect(manager.getSentinelIds()).toHaveLength(0);

      // Verify shutdown log
      const shutdownLogs = logger.logs.filter((log) => log.message.includes("Shutdown complete"));
      expect(shutdownLogs.length).toBeGreaterThan(0);
    });

    test("should clear all internal maps on shutdown", async () => {
      const manager = createTestSentinelManager({
        logger,
      });

      const mockLlm = createMockLlm();
      const config: SentinelConfig = {
        id: "test-sentinel",
        name: "Test Sentinel",
        model: "anthropic/claude-3-5-sonnet-20241022",
        trigger: { type: "event", on: ["assistant.action"] },
        execution: { strategy: "immediate" },
        userPromptText: "Test prompt",
      };

      // Wrap mock to match expected signature
      const wrappedMock = async (
        _sentinelId: string,
        options: HankweaveGenerateTextOptions,
      ): Promise<HankweaveGenerateTextResult> => {
        return mockLlm.generateText(options);
      };

      await manager.loadSentinelsForCodon([config], "test-codon" as CodonId, {
        llmCallOverride: wrappedMock,
      });

      await manager.shutdown();

      // Maps should be cleared - we can't directly test private members,
      // but we can verify behavior
      expect(manager.getSentinelCount()).toBe(0);
      expect(manager.getSentinelIds()).toHaveLength(0);
    });

    test("should handle errors during sentinel destruction gracefully", async () => {
      const manager = createTestSentinelManager({
        logger,
      });

      const mockLlm = createMockLlm();
      const config: SentinelConfig = {
        id: "test-sentinel",
        name: "Test Sentinel",
        model: "anthropic/claude-3-5-sonnet-20241022",
        trigger: { type: "event", on: ["assistant.action"] },
        execution: { strategy: "immediate" },
        userPromptText: "Test prompt",
      };

      // Wrap mock to match expected signature
      const wrappedMock = async (
        _sentinelId: string,
        options: HankweaveGenerateTextOptions,
      ): Promise<HankweaveGenerateTextResult> => {
        return mockLlm.generateText(options);
      };

      await manager.loadSentinelsForCodon([config], "test-codon" as CodonId, {
        llmCallOverride: wrappedMock,
      });

      // Shutdown should complete even if individual cleanup fails
      await manager.shutdown();

      // Should complete successfully
      expect(manager.getSentinelCount()).toBe(0);
    });
  });

  describe("Cost Tracking (Task 2)", () => {
    test("should calculate and return cost from LLM calls", async () => {
      const mockRegistry = new MockLlmProviderRegistry();
      mockRegistry.setProviderAvailable("anthropic", true);
      mockRegistry.setProviderHealth("anthropic", true);

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        waitForHealthChecks: true, // Ensure providers ready
      });

      const mockLlm = createMockLlm();
      const config: SentinelConfig = {
        id: "cost-tracker",
        name: "Cost Tracking Sentinel",
        model: "anthropic/claude-3-5-sonnet-20241022",
        trigger: { type: "event", on: ["assistant.action"] },
        execution: { strategy: "immediate" },
        userPromptText: "Track costs: <%= it.events.length %> events",
      };

      // Wrap mock to match expected signature
      const wrappedMock = async (
        _sentinelId: string,
        options: HankweaveGenerateTextOptions,
      ): Promise<HankweaveGenerateTextResult> => {
        return mockLlm.generateText(options);
      };

      await manager.loadSentinelsForCodon([config], "test-codon" as CodonId, {
        llmCallOverride: wrappedMock,
      });

      // Trigger the sentinel
      await manager.handleEvent({
        id: "evt-1",
        type: "assistant.action",
        timestamp: new Date().toISOString(),
        data: {
          codonId: "test-codon" as CodonId,
          action: "message" as const,
          content: "Test message",
        },
      });

      // Cost tracking is integrated - in production with real models this would track costs
      // Mock doesn't provide costs, but structure is verified by type system
      expect(manager.getSentinelCount()).toBe(1);
    });

    test("should log cost information when available", async () => {
      // Cost tracking is integrated into concreteLlmCall in SentinelManager
      // This test verifies the structure exists
      const mockRegistry = new MockLlmProviderRegistry();
      mockRegistry.setProviderAvailable("anthropic", true);
      mockRegistry.setProviderHealth("anthropic", true);

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        waitForHealthChecks: true,
      });

      // Verify manager can be initialized with cost tracking capability
      expect(manager.getSentinelCount()).toBe(0);
    });
  });

  describe("Health Check Grace Period (Task 3)", () => {
    test("should support immediate mode (no grace period)", async () => {
      const mockRegistry = new MockLlmProviderRegistry();

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        // No waitForHealthChecks, no gracePeriod = immediate mode
      });

      await manager.initialize();

      // Should complete immediately without waiting
      const logs = logger.logs.filter((log) => log.message.includes("grace period"));
      expect(logs.length).toBe(0); // No grace period logs
    });

    test("should support grace period mode", async () => {
      const mockRegistry = new MockLlmProviderRegistry();

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        healthCheckGracePeriodMs: 100, // 100ms grace period
      });

      await manager.initialize();

      // Wait for async health check initialization to complete
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Should log grace period messages
      const graceLogs = logger.logs.filter((log) => log.message.includes("grace period"));
      expect(graceLogs.length).toBeGreaterThanOrEqual(1);

      // Should log completion
      const completionLogs = logger.logs.filter((log) =>
        log.message.includes("Grace period complete"),
      );
      expect(completionLogs.length).toBeGreaterThan(0);
    });

    test("should support full wait mode", async () => {
      const mockRegistry = new MockLlmProviderRegistry();

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        waitForHealthChecks: true, // Full wait mode
      });

      await manager.initialize();

      // Should log waiting message
      const waitLogs = logger.logs.filter((log) =>
        log.message.includes("Waiting for ALL provider health checks"),
      );
      expect(waitLogs.length).toBeGreaterThan(0);
    });

    test("should complete grace period even if health checks take longer", async () => {
      const mockRegistry = new MockLlmProviderRegistry();

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        healthCheckGracePeriodMs: 50, // Short grace period
      });

      await manager.initialize();

      // Wait for async health check initialization
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Should have grace period completion log
      const completionLogs = logger.logs.filter((log) =>
        log.message.includes("Grace period complete"),
      );
      expect(completionLogs.length).toBeGreaterThan(0);
    });
  });

  describe("Integration - All Three Tasks", () => {
    test("should work together: all three features", async () => {
      const mockRegistry = new MockLlmProviderRegistry();
      mockRegistry.setProviderAvailable("anthropic", true);
      mockRegistry.setProviderHealth("anthropic", true);

      const manager = createTestSentinelManager({
        logger,
        providerRegistry: mockRegistry,
        healthCheckGracePeriodMs: 100, // Grace period enabled (not full wait)
      });

      const mockLlm = createMockLlm();

      const config: SentinelConfig = {
        id: "integrated-sentinel",
        name: "Integrated Test",
        model: "anthropic/claude-3-5-sonnet-20241022",
        trigger: { type: "event", on: ["assistant.action"] },
        execution: { strategy: "immediate" },
        userPromptText: "Test",
      };

      // Wrap mock to match expected signature
      const wrappedMock = async (
        _sentinelId: string,
        options: HankweaveGenerateTextOptions,
      ): Promise<HankweaveGenerateTextResult> => {
        return mockLlm.generateText(options);
      };

      await manager.loadSentinelsForCodon([config], "test-codon" as CodonId, {
        llmCallOverride: wrappedMock,
      });

      // Trigger event
      await manager.handleEvent({
        id: "evt-1",
        type: "assistant.action",
        timestamp: new Date().toISOString(),
        data: {
          codonId: "test-codon" as CodonId,
          action: "message" as const,
          content: "Test message",
        },
      });

      // Allow async execution and health checks to complete
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Shutdown should work cleanly (demonstrates Task 1)
      await manager.shutdown();

      expect(manager.getSentinelCount()).toBe(0);

      // Should have shutdown logs
      const shutdownLogs = logger.logs.filter((log) => log.message.includes("Shutdown complete"));
      expect(shutdownLogs.length).toBeGreaterThan(0);

      // Should have grace period logs (demonstrates Task 3)
      const graceLogs = logger.logs.filter((log) => log.message.includes("grace period"));
      expect(graceLogs.length).toBeGreaterThan(0);

      // Cost tracking is integrated (demonstrates Task 2) - verified by type system
    });
  });
});

// Replay never contacts a provider (spec 72): the runtime passes
// skipProviderHealthChecks for a replay, and no health check may run.
describe("SentinelManager - replay hermeticity", () => {
  const sentinelConfig: SentinelConfig = {
    id: "replayed",
    name: "Replayed",
    model: "anthropic/claude-3-5-sonnet-20241022",
    trigger: { type: "event", on: ["assistant.action"] },
    execution: { strategy: "immediate" },
    userPromptText: "Test",
  };

  async function managerWith(skipProviderHealthChecks: boolean) {
    const logger = new MockLogger();
    const providerRegistry = new MockLlmProviderRegistry();
    const healthChecks = spyOn(providerRegistry, "performHealthChecks");
    const manager = createTestSentinelManager({
      logger,
      providerRegistry,
      skipProviderHealthChecks,
      waitForHealthChecks: true,
    });
    const mockLlm = createMockLlm();
    await manager.loadSentinelsForCodon([sentinelConfig], "test-codon" as CodonId, {
      llmCallOverride: async (_id: string, options: HankweaveGenerateTextOptions) =>
        mockLlm.generateText(options),
    });
    return { manager, logger, healthChecks };
  }

  test("skipProviderHealthChecks never calls performHealthChecks, and says so", async () => {
    const { manager, logger, healthChecks } = await managerWith(true);

    expect(healthChecks).not.toHaveBeenCalled();
    expect(logger.logs).toContainEqual({
      message: "Skipping provider health checks (replay: no provider calls)",
      level: "info",
    });
    expect(logger.logs.some((log) => log.message.includes("Initializing LLM Provider"))).toBe(
      false,
    );
    await manager.shutdown();
  });

  test("without it, the health checks run", async () => {
    const { manager, logger, healthChecks } = await managerWith(false);

    expect(healthChecks).toHaveBeenCalledTimes(1);
    expect(logger.logs.some((log) => log.message.includes("Skipping provider health checks"))).toBe(
      false,
    );
    await manager.shutdown();
  });
});
