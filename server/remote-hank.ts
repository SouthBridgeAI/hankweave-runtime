/**
 * Remote Hank Resolver
 *
 * Handles fetching hanks from remote Git repositories with caching.
 * Supports GitHub, GitLab, Bitbucket URLs and SSH git@ URLs.
 *
 * Caching Strategy:
 * - Hanks are cached in system temp directory (cross-platform via os.tmpdir())
 * - Cache is organized by repository hash
 * - Tags/commits: Cached indefinitely (immutable refs)
 * - Branches: Cached with 1-hour TTL (refreshed on expiry)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { readRawHankJson } from "./config.js";

// Cache TTL removed — replaced with git ls-remote hash comparison for branches.

/**
 * Parsed components of a remote hank URL
 */
export interface RemoteHankRef {
  /** Full original URL */
  originalUrl: string;
  /** Clone URL (HTTPS or SSH) */
  cloneUrl: string;
  /** Git reference (branch, tag, or commit) */
  ref: string;
  /** Whether ref is a branch (vs tag/commit) */
  isBranch: boolean;
  /** Path to hank file within repo (default: "hank.json") */
  hankPath: string;
}

/**
 * Information about a cached remote hank
 */
export interface CachedHank {
  /** Local path to the cached repository */
  repoPath: string;
  /** Local path to the hank.json file */
  hankPath: string;
  /** Whether the cache was fresh or had to be fetched */
  wasFresh: boolean;
  /** Timestamp of when the cache was last updated */
  cachedAt: Date;
  /** Resolved git ref (may differ from naive URL parse for slashed branches) */
  resolvedRef?: string;
}

/**
 * Hank summary information for display
 */
export interface HankSummary {
  /** Name from hank meta */
  name?: string;
  /** Description from hank meta */
  description?: string;
  /** Number of codons in the hank */
  codonCount: number;
  /** List of codon names/IDs */
  codonNames: string[];
  /** Source repository URL */
  sourceUrl: string;
  /** Git reference used */
  ref: string;
}

/** Hosts an https:// hank URL may name (with or without www.). */
const KNOWN_HOSTS: Record<string, true> = {
  "github.com": true,
  "gitlab.com": true,
  "bitbucket.org": true,
};

/**
 * Check if a path looks like a remote repository URL.
 *
 * Supported formats:
 * - https://github.com/user/repo
 * - https://github.com/user/repo.git
 * - https://github.com/user/repo#branch
 * - https://github.com/user/repo/tree/branch
 * - https://github.com/user/repo/tree/branch/path/to/hank.json
 * - git@github.com:user/repo.git
 * - git@github.com:user/repo#branch
 *
 * @param hankPath - Path or URL to check
 * @returns true if it looks like a remote URL
 */
export function isRemoteHankUrl(hankPath: string): boolean {
  // HTTPS URLs on a known host. The host itself, never a substring of the URL:
  // https://evil.example/github.com/org/repo is on evil.example.
  if (hankPath.startsWith("https://") || hankPath.startsWith("http://")) {
    if (!URL.canParse(hankPath)) return false;
    return Object.hasOwn(KNOWN_HOSTS, new URL(hankPath).hostname.replace(/^www\./, ""));
  }

  // SSH URLs (git@host:user/repo)
  if (hankPath.startsWith("git@")) {
    return true;
  }

  return false;
}

/**
 * Parse a remote hank URL into its components.
 *
 * Handles various URL formats:
 * - https://github.com/user/repo → main branch, hank.json
 * - https://github.com/user/repo#v1.0.0 → tag v1.0.0, hank.json
 * - https://github.com/user/repo/tree/branch → specific branch
 * - https://github.com/user/repo/tree/branch/path/to/hank.json → specific file
 * - git@github.com:user/repo.git#branch → SSH with branch
 *
 * @param url - Remote hank URL
 * @returns Parsed components
 */
export function parseRemoteHankUrl(url: string): RemoteHankRef {
  let cloneUrl: string;
  let ref = "main"; // Default to main branch
  let isBranch = true;
  let hankPath = "hank.json";

  // Handle SSH URLs (git@host:user/repo)
  if (url.startsWith("git@")) {
    const hashIndex = url.indexOf("#");
    if (hashIndex !== -1) {
      cloneUrl = url.substring(0, hashIndex);
      const fragment = url.substring(hashIndex + 1);
      // Check if fragment contains a path
      if (fragment.includes("/")) {
        const parts = fragment.split("/");
        ref = parts[0];
        hankPath = parts.slice(1).join("/") || "hank.json";
      } else {
        ref = fragment;
      }
      // Heuristic: refs that look like tags or commits
      isBranch = !isTagOrCommitRef(ref);
    } else {
      cloneUrl = url;
    }
    // Ensure .git suffix
    if (!cloneUrl.endsWith(".git")) {
      cloneUrl += ".git";
    }
  }
  // Handle HTTPS URLs
  else if (url.startsWith("https://") || url.startsWith("http://")) {
    const parsed = new URL(url);

    // Extract clone URL base
    const pathParts = parsed.pathname.split("/").filter((p) => p);

    if (pathParts.length < 2) {
      throw new Error(`Invalid repository URL: ${url}`);
    }

    const user = pathParts[0];
    const repo = pathParts[1].replace(/\.git$/, "");

    cloneUrl = `https://${parsed.host}/${user}/${repo}.git`;

    // Parse ref from path: /tree/branch/... or /blob/branch/...
    if (pathParts.length > 3 && (pathParts[2] === "tree" || pathParts[2] === "blob")) {
      ref = pathParts[3];
      isBranch = !isTagOrCommitRef(ref);

      // Check for hank path in remaining parts
      if (pathParts.length > 4) {
        hankPath = pathParts.slice(4).join("/");
        if (!hankPath.endsWith(".json")) {
          hankPath = path.join(hankPath, "hank.json");
        }
      }
    }

    // Handle fragment (#branch or #tag)
    if (parsed.hash) {
      const fragment = parsed.hash.substring(1);
      if (fragment.includes("/")) {
        const parts = fragment.split("/");
        ref = parts[0];
        hankPath = parts.slice(1).join("/") || hankPath;
      } else {
        ref = fragment;
      }
      isBranch = !isTagOrCommitRef(ref);
    }
  } else {
    throw new Error(`Unsupported URL format: ${url}`);
  }

  return {
    originalUrl: url,
    cloneUrl,
    ref,
    isBranch,
    hankPath,
  };
}

/**
 * Extract the full path after /tree/ (or /blob/) or after # from a remote URL.
 * Returns null when there's no ambiguity (no extra path segments beyond the ref).
 *
 * Example: ".../tree/release/alpha/learning/examples/clausetta"
 *   → "release/alpha/learning/examples/clausetta"
 */
function extractFullRefPath(url: string): string | null {
  if (url.startsWith("git@")) {
    const hashIndex = url.indexOf("#");
    if (hashIndex !== -1) {
      const fragment = url.substring(hashIndex + 1);
      return fragment.includes("/") ? fragment : null;
    }
    return null;
  }

  try {
    const parsed = new URL(url);
    const pathParts = parsed.pathname.split("/").filter((p) => p);

    // For #fragment syntax: always use fragment if it contains slashes
    if (parsed.hash) {
      const fragment = parsed.hash.substring(1);
      return fragment.includes("/") ? fragment : null;
    }

    // For /tree/ syntax: need at least 2 segments after "tree" for ambiguity
    // (pathParts[0]=user, [1]=repo, [2]=tree, [3]=ref, [4+]=path)
    if (pathParts.length > 4 && (pathParts[2] === "tree" || pathParts[2] === "blob")) {
      return pathParts.slice(3).join("/");
    }
  } catch {
    // Invalid URL — no disambiguation possible
  }

  return null;
}

/**
 * Resolve an ambiguous ref path by checking the repo's actual branches and tags.
 * Given "release/alpha/learning/examples/clausetta", queries git ls-remote to find
 * that "release/alpha" is a real branch, and the rest is the file path.
 *
 * @returns Resolved ref, hankPath, and isBranch — or null if disambiguation failed
 */
async function resolveAmbiguousRef(
  cloneUrl: string,
  fullRefPath: string,
): Promise<{ ref: string; hankPath: string; isBranch: boolean } | null> {
  try {
    const simpleGit = await import("simple-git");
    const git = simpleGit.simpleGit();

    const headsOutput = await git.listRemote(["--heads", cloneUrl]);
    const tagsOutput = await git.listRemote(["--tags", cloneUrl]);

    // Parse ref names from "hash\trefs/heads/branch-name" lines
    const branchRefs = new Set<string>();
    const tagRefs = new Set<string>();

    for (const line of headsOutput.split("\n")) {
      const match = line.match(/refs\/heads\/(.+)$/);
      if (match) branchRefs.add(match[1]);
    }
    for (const line of tagsOutput.split("\n")) {
      const match = line.match(/refs\/tags\/(.+)$/);
      if (match) tagRefs.add(match[1].replace(/\^{}$/, ""));
    }

    // Combine and sort by length descending (longest match first)
    const allRefs = [...branchRefs, ...tagRefs];
    allRefs.sort((a, b) => b.length - a.length);

    for (const ref of allRefs) {
      if (fullRefPath === ref || fullRefPath.startsWith(`${ref}/`)) {
        const remaining = fullRefPath.slice(ref.length).replace(/^\//, "");
        let hankPath = remaining || "hank.json";
        if (hankPath && !hankPath.endsWith(".json")) {
          hankPath = path.join(hankPath, "hank.json");
        }
        return { ref, hankPath, isBranch: branchRefs.has(ref) };
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Heuristic to determine if a ref is a tag/commit vs a branch.
 * Tags often have semantic versioning patterns.
 * Commits are 40-char hex strings.
 */
function isTagOrCommitRef(ref: string): boolean {
  // Full SHA-1 commit hash
  if (/^[a-f0-9]{40}$/i.test(ref)) {
    return true;
  }
  // Short commit hash (at least 7 chars)
  if (/^[a-f0-9]{7,}$/i.test(ref) && ref.length <= 12) {
    return true;
  }
  // Semantic version tag (v1.0.0, 1.2.3, etc.)
  if (/^v?\d+\.\d+(\.\d+)?/.test(ref)) {
    return true;
  }
  return false;
}

/**
 * Get the cache directory path for a repository.
 *
 * Uses system temp directory for cross-platform compatibility.
 * Cache is organized by hash of clone URL.
 *
 * @param cloneUrl - Repository clone URL
 * @returns Path to cache directory
 */
function getCacheDir(cloneUrl: string): string {
  const hash = crypto.createHash("sha256").update(cloneUrl).digest("hex").substring(0, 16);
  return path.join(os.tmpdir(), "hankweave-hanks", hash);
}

/**
 * Get the cache metadata file path.
 */
function getCacheMetaPath(cacheDir: string): string {
  return path.join(cacheDir, ".hankweave-cache-meta.json");
}

/**
 * Check if cache is valid.
 * - Tags/commits: valid if cache exists (immutable refs)
 * - Branches: valid if the cached commit hash matches the remote tip
 *   (checked via git ls-remote, a single lightweight network roundtrip)
 */
async function isCacheValid(
  cacheDir: string,
  isBranch: boolean,
  cloneUrl: string,
  ref: string,
): Promise<boolean> {
  const metaPath = getCacheMetaPath(cacheDir);

  if (!fs.existsSync(metaPath)) {
    return false;
  }

  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8"));

    // Tags/commits never expire (immutable refs)
    if (!isBranch) {
      return true;
    }

    // For branches, check if the remote tip has advanced past our cached hash
    if (!meta.commitHash) {
      return false; // Old cache format without hash — force refresh
    }

    try {
      const remoteHash = await getRemoteTipHash(cloneUrl, ref);
      if (!remoteHash) {
        // Network error or branch not found — use cache as fallback
        return true;
      }
      return remoteHash === meta.commitHash;
    } catch {
      // ls-remote failed (offline?) — use cache as fallback
      return true;
    }
  } catch {
    return false;
  }
}

/**
 * Get the commit hash at the tip of a remote branch.
 * Uses git ls-remote — a single lightweight network roundtrip (no data transfer).
 */
async function getRemoteTipHash(cloneUrl: string, ref: string): Promise<string | null> {
  try {
    const simpleGit = await import("simple-git");
    const git = simpleGit.simpleGit();
    const result = await git.listRemote(["--heads", cloneUrl, ref]);

    // Output format: "<hash>\trefs/heads/<branch>"
    const line = result.trim().split("\n")[0];
    if (line) {
      return line.split("\t")[0] || null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Write cache metadata.
 */
function writeCacheMeta(
  cacheDir: string,
  ref: string,
  isBranch: boolean,
  commitHash?: string,
): void {
  const metaPath = getCacheMetaPath(cacheDir);
  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        cachedAt: new Date().toISOString(),
        ref,
        isBranch,
        commitHash,
      },
      null,
      2,
    ),
  );
}

/**
 * Resolve a remote hank URL to a local path.
 *
 * This is the main entry point for remote hank resolution:
 * 1. Parse the URL to extract repo, ref, and path
 * 2. Check cache validity
 * 3. Clone/fetch if needed
 * 4. Return local path to hank.json
 *
 * @param url - Remote hank URL
 * @returns Cached hank information including local path
 */
export async function resolveRemoteHank(url: string): Promise<CachedHank> {
  const parsed = parseRemoteHankUrl(url);

  // Disambiguate refs that contain slashes (e.g. "release/alpha").
  // The sync parser can't tell where the branch name ends and the path begins,
  // so we check the repo's actual refs via git ls-remote.
  const fullRefPath = extractFullRefPath(url);
  if (fullRefPath) {
    const resolved = await resolveAmbiguousRef(parsed.cloneUrl, fullRefPath);
    if (resolved) {
      parsed.ref = resolved.ref;
      parsed.hankPath = resolved.hankPath;
      parsed.isBranch = resolved.isBranch;
    }
  }

  const cacheDir = getCacheDir(parsed.cloneUrl);

  // Check if we have a valid cache (uses git ls-remote for branches)
  if (await isCacheValid(cacheDir, parsed.isBranch, parsed.cloneUrl, parsed.ref)) {
    const hankPath = path.join(cacheDir, parsed.hankPath);

    if (fs.existsSync(hankPath)) {
      const meta = JSON.parse(fs.readFileSync(getCacheMetaPath(cacheDir), "utf-8"));
      return {
        repoPath: cacheDir,
        hankPath,
        wasFresh: true,
        cachedAt: new Date(meta.cachedAt),
        resolvedRef: parsed.ref,
      };
    }
  }

  // Need to fetch/clone
  await fetchRemoteHank(parsed, cacheDir);

  const hankPath = path.join(cacheDir, parsed.hankPath);

  if (!fs.existsSync(hankPath)) {
    throw new Error(
      `Hank file not found in repository: ${parsed.hankPath}\nRepository: ${parsed.cloneUrl}`,
    );
  }

  // Store the commit hash for future cache validation
  let commitHash: string | undefined;
  try {
    const simpleGit = await import("simple-git");
    const repoGit = simpleGit.simpleGit(cacheDir);
    const log = await repoGit.log({ maxCount: 1 });
    commitHash = log.latest?.hash;
  } catch {
    // Non-critical — cache will still work, just won't have hash for comparison
  }

  writeCacheMeta(cacheDir, parsed.ref, parsed.isBranch, commitHash);

  return {
    repoPath: cacheDir,
    hankPath,
    wasFresh: false,
    cachedAt: new Date(),
    resolvedRef: parsed.ref,
  };
}

/**
 * Fetch/clone a remote repository.
 *
 * Uses simple-git for git operations.
 */
async function fetchRemoteHank(parsed: RemoteHankRef, cacheDir: string): Promise<void> {
  // Dynamically import simple-git (it's a peer dependency)
  let simpleGit: typeof import("simple-git");
  try {
    simpleGit = await import("simple-git");
  } catch {
    throw new Error(
      "Remote hanks require the 'simple-git' package. Install it with: npm install simple-git",
    );
  }

  const git = simpleGit.simpleGit();

  // Ensure cache directory exists
  fs.mkdirSync(cacheDir, { recursive: true });

  // Check if repo already exists
  const repoExists = fs.existsSync(path.join(cacheDir, ".git"));

  if (repoExists) {
    // Fetch and checkout the specific ref
    const repoGit = simpleGit.simpleGit(cacheDir);
    await repoGit.fetch(["--all", "--prune"]);

    try {
      await repoGit.checkout(parsed.ref, ["--force"]);
    } catch (checkoutError) {
      // If the default "main" doesn't exist, try "master" (same fallback as clone path)
      if (parsed.isBranch && parsed.ref === "main") {
        try {
          await repoGit.checkout("master", ["--force"]);
          parsed.ref = "master";
        } catch {
          throw checkoutError;
        }
      } else {
        throw checkoutError;
      }
    }

    if (parsed.isBranch) {
      // For branches, fetch and hard-reset to remote HEAD.
      // We use reset --hard instead of pull because this is a cache directory
      // where we never make local edits. pull fails when the remote history
      // was rewritten (e.g., orphan branch + force push) since git can't
      // reconcile divergent branches. reset --hard always works.
      await repoGit.fetch("origin", parsed.ref);
      await repoGit.reset(["--hard", `origin/${parsed.ref}`]);
    }
  } else {
    // Clone fresh
    try {
      await git.clone(parsed.cloneUrl, cacheDir, [
        "--branch",
        parsed.ref,
        "--single-branch",
        "--depth",
        "1",
      ]);
    } catch (cloneError) {
      // If the default branch ("main") doesn't exist, try "master"
      if (parsed.isBranch && parsed.ref === "main") {
        // Clean up failed clone attempt
        if (fs.existsSync(cacheDir)) {
          fs.rmSync(cacheDir, { recursive: true, force: true });
          fs.mkdirSync(cacheDir, { recursive: true });
        }
        try {
          await git.clone(parsed.cloneUrl, cacheDir, [
            "--branch",
            "master",
            "--single-branch",
            "--depth",
            "1",
          ]);
          // Update the ref so cache metadata is correct
          parsed.ref = "master";
        } catch {
          // Both failed - throw the original error
          throw cloneError;
        }
      } else {
        throw cloneError;
      }
    }
  }

  // Write cache metadata
  writeCacheMeta(cacheDir, parsed.ref, parsed.isBranch);
}

/** Just what a summary displays; full validation happens later in validateHank. */
const hankSummarySchema = z.object({
  meta: z.object({ name: z.string().optional(), description: z.string().optional() }).optional(),
  hank: z.array(z.unknown()),
});
const summaryItemSchema = z.union([
  z.object({ type: z.literal("loop"), codons: z.array(z.unknown()) }),
  z.object({ name: z.string() }),
]);

/**
 * Get a summary of a hank for display. Reads names only: model validation
 * waits for validateHank, after the model catalog has had its chance to
 * learn a model newer than the bundled data.
 *
 * @param hankPath - Local path to hank.json
 * @param sourceUrl - Original remote URL
 * @param ref - Git ref used
 * @returns Hank summary
 * @throws Error when the file is missing or has no `hank` array
 */
export function getHankSummary(hankPath: string, sourceUrl: string, ref: string): HankSummary {
  const parsed = hankSummarySchema.safeParse(readRawHankJson(hankPath));
  if (!parsed.success) {
    throw new Error(`Invalid hank file ${hankPath}: expected a "hank" array of codons`);
  }

  // Flatten codons to get all codon names (handling loops)
  const codonNames: string[] = [];
  function extractCodonNames(configs: readonly unknown[]): void {
    for (const config of configs) {
      const item = summaryItemSchema.safeParse(config);
      if (!item.success) continue;
      if ("codons" in item.data) extractCodonNames(item.data.codons);
      else codonNames.push(item.data.name);
    }
  }
  extractCodonNames(parsed.data.hank);

  return {
    name: parsed.data.meta?.name,
    description: parsed.data.meta?.description,
    codonCount: codonNames.length,
    codonNames,
    sourceUrl,
    ref,
  };
}

/**
 * Display hank summary in a formatted way.
 *
 * Called when loading a remote hank to show the user what they're running.
 * No confirmation needed - "power user" model assumes intent to run.
 */
export function displayHankSummary(summary: HankSummary, title = "Remote Hank"): void {
  console.log(`\n📦 ${title}`);
  console.log("────────────────────────────────────────────");

  if (summary.name) {
    console.log(`  Name: ${summary.name}`);
  }
  if (summary.description) {
    console.log(`  Description: ${summary.description}`);
  }

  console.log(`  Source: ${summary.sourceUrl}`);
  console.log(`  Ref: ${summary.ref}`);
  console.log(`  Codons: ${summary.codonCount}`);

  if (summary.codonNames.length > 0) {
    const displayNames =
      summary.codonNames.length <= 5
        ? summary.codonNames.join(", ")
        : `${summary.codonNames.slice(0, 5).join(", ")}... (+${summary.codonNames.length - 5} more)`;
    console.log(`  Sequence: ${displayNames}`);
  }

  console.log("────────────────────────────────────────────\n");
}
