import type { BuildOutput } from "bun";

/** Shared by the npm build and the Node smoke test for the shipped CLI. */
export async function buildCli(outdir: string): Promise<BuildOutput> {
  return Bun.build({
    entrypoints: ["./server/index.ts"],
    outdir,
    target: "node",
    format: "esm",
    minify: true,
    // Built for us, not shipped: package.json's "files" leaves dist/index.js.map
    // out. To read a user's minified stack trace, build the release's tag (the
    // pinned Bun and the lockfile make it byte-identical) and use this map.
    sourcemap: "external",
    splitting: false, // Single file bundle for easier distribution
    metafile: true, // scripts/build.ts lists the inlined packages in dist/THIRD_PARTY_LICENSES

    // Keep these as external - they're runtime dependencies
    // Most packages will be bundled for portability and minification
    external: [
      // Keep AI SDK packages external - they have their own dependencies.
      // Bedrock above all: it imports @ai-sdk/anthropic/internal and pins the
      // exact anthropic it was built against, which npm honours only when
      // Bedrock is installed as itself rather than inlined here.
      "ai",
      "@ai-sdk/amazon-bedrock",
      "@ai-sdk/anthropic",
      "@ai-sdk/google",
      "@ai-sdk/groq",
      "@ai-sdk/openai",
      // The embedded Pi agent and its transitive undici must stay external:
      // inlined undici defeats Bun's built-in undici interception and calls
      // node:worker_threads.markAsUncloneable (absent in Bun ≤1.3 / Node <22.10)
      // at CacheStorage construction → crash in the bundled dist.
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-ai",
      "undici",
      // crossws and srvx will bring their platform-specific implementations
      "crossws",
      "srvx",
    ],
  });
}
