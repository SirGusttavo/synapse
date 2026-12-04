#!/usr/bin/env node
/**
 * SYNAPSE Architecture & Dependency Cycle Auditor.
 * Verifies:
 *  1. Zero circular dependencies between TypeScript source files under src/
 *  2. Zero circular dependencies between modules under src/modules/
 *  3. Zero outgoing imports from src/kernel/ to non-kernel layers
 */
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const srcRoot = path.join(rootDir, "src");

function walkTsFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

function resolveRelativeImport(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier.replace(/\.js$/, ""));
  const candidates = [`${base}.ts`, path.join(base, "index.ts")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return path.relative(srcRoot, candidate).replace(/\\/g, "/");
    }
  }
  return null;
}

function findCycles(graph) {
  const visited = new Set();
  const stack = new Set();
  const pathStack = [];
  const cycles = [];

  function dfs(node) {
    visited.add(node);
    stack.add(node);
    pathStack.push(node);

    for (const next of graph.get(node) ?? []) {
      if (!visited.has(next)) {
        dfs(next);
      } else if (stack.has(next)) {
        const idx = pathStack.indexOf(next);
        cycles.push([...pathStack.slice(idx), next]);
      }
    }

    pathStack.pop();
    stack.delete(node);
  }

  for (const node of graph.keys()) {
    if (!visited.has(node)) {
      dfs(node);
    }
  }
  return cycles;
}

const files = walkTsFiles(srcRoot);
const fileGraph = new Map();
const moduleGraph = new Map();
const kernelOutgoing = [];

const importRegex = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?from\s+)?["'](\.[^"']+)["']/g;

for (const absFile of files) {
  const relFile = path.relative(srcRoot, absFile).replace(/\\/g, "/");
  const content = fs.readFileSync(absFile, "utf8");
  const deps = new Set();
  let match = importRegex.exec(content);
  while (match !== null) {
    const target = resolveRelativeImport(absFile, match[1]);
    if (target) {
      deps.add(target);
      if (relFile.startsWith("kernel/") && !target.startsWith("kernel/")) {
        kernelOutgoing.push(`${relFile} -> ${target}`);
      }
      const fromMod = relFile.startsWith("modules/") ? relFile.split("/")[1] : null;
      const toMod = target.startsWith("modules/") ? target.split("/")[1] : null;
      if (fromMod && toMod && fromMod !== toMod) {
        if (!moduleGraph.has(fromMod)) {
          moduleGraph.set(fromMod, new Set());
        }
        moduleGraph.get(fromMod).add(toMod);
      }
    }
    match = importRegex.exec(content);
  }
  fileGraph.set(relFile, deps);
}

const fileCycles = findCycles(fileGraph);
const moduleCycles = findCycles(moduleGraph);

const report = {
  filesScanned: files.length,
  fileCycles,
  moduleCycles,
  kernelOutgoing,
};

console.log(JSON.stringify(report, null, 2));

if (fileCycles.length > 0 || moduleCycles.length > 0 || kernelOutgoing.length > 0) {
  process.exit(1);
}
