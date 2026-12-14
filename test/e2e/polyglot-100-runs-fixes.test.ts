import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@lattice/adapters';
import {
  claimTask,
  computeBlastRadius,
  createTask,
  evaluateHookEvent,
  initLivingSpec,
  loadConfig,
  loadLocalIdentity,
  openStateDb,
  parseMultiLangDiagnostics,
  probeFileImports,
  queryRepoMap,
  refreshRepoMap,
  releaseTask,
  resolveRepoPaths,
  runExecutionWave,
  scanContentForLaziness,
  validateChangeSpec,
} from '@lattice/core';

const tempDirs: string[] = [];
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BIN_JS = path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'poly@lattice.dev']);
  git(dir, ['config', 'user.name', 'Poly Tester']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Polyglot 100-Run Frontend & Backend Fixes', () => {
  it('blocks hardcoded secrets in real-time pre_tool and guards Java/Ruby prod secret files', () => {
    const repo = makeTempDir('lt-poly-sec-');
    initGitRepo(repo, {
      'pom.xml': '<project><artifactId>orders</artifactId></project>\n',
      Gemfile: 'source "https://rubygems.org"\n',
      'src/main/java/com/acme/Order.java': 'package com.acme;\npublic class Order {}\n',
    });

    initProject({ cwd: repo, targets: ['claude'], auto: true });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const identity = loadLocalIdentity(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      // 1. Java application-prod.yml and Ruby master.key are auto-added to forbiddenPaths
      const prodDecision = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: 'src/main/resources/application-prod.yml',
        content: 'spring:\n  datasource:\n    password: x\n',
      });
      expect(prodDecision.decision).toBe('deny');
      expect(prodDecision.ruleId).toBe('forbidden-repo-path');

      // 2. Hardcoded AWS/GitHub tokens are blocked in real-time pre_tool BEFORE writing to disk
      const syntheticAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
      const secretDecision = evaluateHookEvent(db, paths, config, identity, {
        event: 'pre_tool',
        client: 'claude',
        cwd: repo,
        toolName: 'Write',
        filePath: 'src/main/java/com/acme/Order.java',
        content: `package com.acme;\n// key=${syntheticAws}\npublic class Order {}\n`,
      });
      expect(secretDecision.decision).toBe('deny');
      expect(secretDecision.ruleId).toBe('secret-api-token');
    } finally {
      db.close();
    }
  });

  it('routes `lt --cwd <repo> hook pre_tool` cleanly through the fast-path', () => {
    const repo = makeTempDir('lt-poly-cwd-hook-');
    initGitRepo(repo, {
      'src/app.ts': 'export const ok = 1;\n',
    });
    initProject({ cwd: repo, targets: ['claude'] });

    const res = spawnSync(
      process.execPath,
      [BIN_JS, '--cwd', repo, 'hook', 'pre_tool', '--client', 'claude'],
      {
        cwd: os.tmpdir(),
        input: JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: 'src/app.ts', content: '// ... existing code\n' },
        }),
        encoding: 'utf8',
      },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('"deny"');
  });

  it('indexes Vue 3 and Svelte 5 SFCs in repo_map, traces blast radius, and probes SFC imports', () => {
    const repo = makeTempDir('lt-poly-sfc-');
    initGitRepo(repo, {
      'package.json': JSON.stringify({
        name: 'sfc-app',
        dependencies: { vue: '^3.5.0', svelte: '^5.0.0' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
      }),
      'src/composables/useCart.ts':
        'export function calcCartTotal(xs: number[]) { return xs.length; }\n',
      'src/components/CartDrawer.vue': [
        '<script setup lang="ts">',
        "import { calcCartTotal } from '@/composables/useCart';",
        'function renderTotal(items: number[]) {',
        '  return calcCartTotal(items);',
        '}',
        '</script>',
        '<template><div>{{ renderTotal([1]) }}</div></template>',
      ].join('\n'),
      'src/components/MiniCart.svelte': [
        '<script lang="ts">',
        "import { calcCartTotal } from '../composables/useCart';",
        'export function getSubtotal(items: number[]) { return calcCartTotal(items); }',
        '</script>',
        '<section>{getSubtotal([1])}</section>',
      ].join('\n'),
    });

    initProject({ cwd: repo, targets: ['claude'], auto: true });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      refreshRepoMap(db, repo);
      const map = queryRepoMap(db, repo);
      const mappedPaths = map.entries.map((e) => e.relPath);
      expect(mappedPaths).toContain('src/components/CartDrawer.vue');
      expect(mappedPaths).toContain('src/components/MiniCart.svelte');

      const blast = computeBlastRadius(
        db,
        paths,
        config,
        'src/composables/useCart.ts#calcCartTotal',
      );
      const impacted = blast.impactedFiles.map((f) => f.file);
      expect(impacted).toContain('src/components/CartDrawer.vue');
      expect(impacted).toContain('src/components/MiniCart.svelte');
    } finally {
      db.close();
    }

    // Valid Vue SFC import -> 0 issues
    expect(probeFileImports(repo, 'src/components/CartDrawer.vue')).toEqual([]);

    // Hallucinated Vue SFC import -> caught with exact line number
    const badIssues = probeFileImports(
      repo,
      'src/components/Broken.vue',
      `<template><div/></template>\n<script setup lang="ts">\nimport { ghost } from '@/composables/missingCart';\n</script>\n`,
    );
    expect(badIssues.length).toBeGreaterThan(0);
    expect(badIssues[0]?.line).toBe(3);
  });

  it('probes polyglot local imports without stdlib false positives and traces Dart/Ruby/PHP blast radius', () => {
    const repo = makeTempDir('lt-poly-imports-');
    initGitRepo(repo, {
      'go.mod': 'module github.com/acme/app\n\ngo 1.22\n',
      'internal/auth/jwt.go': 'package auth\nfunc Sign() string { return "ok" }\n',
      'Cargo.toml': '[package]\nname = "acme"\nversion = "0.1.0"\n',
      'src/auth.rs': 'pub fn verify() -> bool { true }\n',
      'pyproject.toml': '[project]\nname = "acme"\n',
      'app/auth/jwt.py': 'def verify(): return True\n',
      'pom.xml': '<project><artifactId>acme</artifactId></project>\n',
      'src/main/java/com/acme/auth/JwtService.java':
        'package com.acme.auth;\npublic class JwtService {}\n',
      'pubspec.yaml': 'name: acme_app\n',
      'lib/auth/auth_service.dart': 'class AuthService {}\n',
      'lib/screens/login.dart': "import '../auth/auth_service.dart';\nclass Login {}\n",
      'app/services/token_service.rb': 'class TokenService; end\n',
      'app/controllers/sessions_controller.rb':
        "require_relative '../services/token_service'\nclass SessionsController; end\n",
      'composer.json': '{"name":"acme/app"}\n',
      'app/Services/PaymentService.php':
        '<?php\nnamespace App\\Services;\nclass PaymentService {}\n',
      'app/Http/Controllers/CheckoutController.php':
        '<?php\nnamespace App\\Http\\Controllers;\nuse App\\Services\\PaymentService;\nclass CheckoutController {}\n',
    });

    // Go: stdlib + valid local = 0 issues; hallucinated internal = 1 issue
    expect(
      probeFileImports(
        repo,
        'internal/handler/ok.go',
        'package handler\nimport (\n  "fmt"\n  "github.com/acme/app/internal/auth"\n)\n',
      ),
    ).toEqual([]);
    expect(
      probeFileImports(
        repo,
        'internal/handler/bad.go',
        'package handler\nimport "github.com/acme/app/internal/ghost"\n',
      ),
    ).toHaveLength(1);

    // Rust: std + valid crate:: = 0 issues; hallucinated crate:: = 1 issue
    expect(
      probeFileImports(
        repo,
        'src/routes.rs',
        'use std::collections::HashMap;\nuse crate::auth::verify;\n',
      ),
    ).toEqual([]);
    expect(probeFileImports(repo, 'src/bad.rs', 'use crate::ghost::nope;\n')).toHaveLength(1);

    // Python: stdlib + valid local app.* = 0 issues; hallucinated app.* = 1 issue
    expect(
      probeFileImports(repo, 'app/orders.py', 'import json\nfrom app.auth.jwt import verify\n'),
    ).toEqual([]);
    expect(
      probeFileImports(repo, 'app/bad.py', 'from app.auth.ghost_mod import nope\n'),
    ).toHaveLength(1);

    // Java: java.util + valid local com.acme.* = 0 issues; hallucinated com.acme.* = 1 issue
    expect(
      probeFileImports(
        repo,
        'src/main/java/com/acme/api/Ok.java',
        'package com.acme.api;\nimport java.util.List;\nimport com.acme.auth.JwtService;\n',
      ),
    ).toEqual([]);
    expect(
      probeFileImports(
        repo,
        'src/main/java/com/acme/api/Bad.java',
        'package com.acme.api;\nimport com.acme.auth.GhostService;\n',
      ),
    ).toHaveLength(1);

    // Dart & Ruby probes
    expect(
      probeFileImports(
        repo,
        'lib/screens/ok.dart',
        "import 'dart:async';\nimport '../auth/auth_service.dart';\n",
      ),
    ).toEqual([]);
    expect(
      probeFileImports(repo, 'lib/screens/bad.dart', "import '../auth/ghost.dart';\n"),
    ).toHaveLength(1);
    expect(
      probeFileImports(
        repo,
        'app/controllers/ok.rb',
        "require_relative '../services/token_service'\n",
      ),
    ).toEqual([]);
    expect(
      probeFileImports(repo, 'app/controllers/bad.rb', "require_relative '../services/ghost'\n"),
    ).toHaveLength(1);

    // Dart, Ruby & PHP blast radius graphs
    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);
    const db = openStateDb(paths.stateDbPath);
    try {
      refreshRepoMap(db, repo);
      expect(
        computeBlastRadius(
          db,
          paths,
          config,
          'lib/auth/auth_service.dart#AuthService',
        ).impactedFiles.map((f) => f.file),
      ).toContain('lib/screens/login.dart');
      expect(
        computeBlastRadius(
          db,
          paths,
          config,
          'app/services/token_service.rb#TokenService',
        ).impactedFiles.map((f) => f.file),
      ).toContain('app/controllers/sessions_controller.rb');
      expect(
        computeBlastRadius(
          db,
          paths,
          config,
          'app/Services/PaymentService.php#PaymentService',
        ).impactedFiles.map((f) => f.file),
      ).toContain('app/Http/Controllers/CheckoutController.php');
    } finally {
      db.close();
    }
  });

  it('catches Kotlin TODO(msg), Dart UnimplementedError(msg), Vue HTML truncation, C#/PHP diagnostics, bullet deltas, and wave main-branch release', async () => {
    const repo = makeTempDir('lt-poly-misc-');
    initGitRepo(repo, {
      'src/app.ts': 'export const ok = 1;\n',
    });
    initProject({ cwd: repo, targets: ['claude'] });
    const paths = resolveRepoPaths(repo);
    const config = loadConfig(paths);

    // 1. Kotlin TODO("msg"), Dart UnimplementedError('msg'), Vue HTML truncation
    expect(
      scanContentForLaziness('Auth.kt', 'fun run() { TODO("implement") }', config, {
        mode: 'pre_edit',
      }).issues.some((i) => i.severity === 'block'),
    ).toBe(true);
    expect(
      scanContentForLaziness(
        'auth.dart',
        "void run() { throw UnimplementedError('later'); }",
        config,
        {
          mode: 'pre_edit',
        },
      ).issues.some((i) => i.severity === 'block'),
    ).toBe(true);
    expect(
      scanContentForLaziness(
        'Card.vue',
        '<template><!-- ... existing markup --></template>',
        config,
        {
          mode: 'pre_edit',
        },
      ).issues.some((i) => i.severity === 'block'),
    ).toBe(true);

    // 2. C# CS1061 & PHP Fatal error diagnostics
    const csDiag = parseMultiLangDiagnostics(
      'Controllers/PaymentController.cs(5,36): error CS1061: AuthService does not contain Nope',
    );
    expect(csDiag.diagnostics[0]?.code).toBe('CS1061');
    expect(csDiag.diagnostics[0]?.line).toBe(5);

    const phpDiag = parseMultiLangDiagnostics(
      'PHP Fatal error: Uncaught Error: Call to undefined method in app/Checkout.php on line 19',
    );
    expect(phpDiag.diagnostics[0]?.code).toBe('PHP');
    expect(phpDiag.diagnostics[0]?.line).toBe(19);

    // 3. OpenSpec bulleted delta `- REQ-AUTH-02: ...` validates cleanly
    const db = openStateDb(paths.stateDbPath);
    try {
      initLivingSpec(db, paths, {
        domain: 'auth',
        tracks: ['src/**'],
        requirements: [{ id: 'REQ-AUTH-01', title: 'Verify JWT' }],
      });
      const t = createTask(db, paths, config, {
        actor: 'architect',
        title: 'Add rotation',
        rigor: 'L2',
        domain: 'auth',
        goal: 'Rotate refresh tokens cleanly',
        allow: ['src/**'],
        steps: [{ id: 'S1', title: 'Add helper' }],
        acs: [
          {
            id: 'AC-1',
            text: 'Rotation unit tests verify single-use token invalidation',
            kind: 'functional',
            verify: 'node -e "process.exit(0)"',
          },
        ],
        context: { common: ['src/app.ts#ok'], implement: [], review: [], debug: [] },
        deltaMarkdown: '### ADDED\n- REQ-AUTH-02: Rotate refresh tokens on use\n',
      });
      const val = validateChangeSpec(db, paths, t.id);
      expect(val.issues.filter((i) => i.severity === 'block')).toEqual([]);
      expect(val.passed).toBe(true);
      expect(val.summary.deltaCounts.added).toBe(1);

      // 4. Task claimed on `main` and then released MUST NOT crash `lt wave` with main worktree collision
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-m', 'init lattice']);
      const tWave = createTask(db, paths, config, {
        actor: 'dev-a',
        title: 'Released main task',
        rigor: 'L1',
        allow: ['src/released.ts'],
      });
      claimTask(db, paths, config, {
        taskId: tWave.id,
        actor: 'dev-a',
        branch: 'main',
        worktreePath: repo,
      });
      releaseTask(db, paths, config, { taskId: tWave.id, actor: 'dev-a' });

      const workerScript = path.join(makeTempDir('lt-poly-worker-'), 'worker.mjs');
      fs.writeFileSync(
        workerScript,
        `import fs from 'node:fs';\nimport { execFileSync } from 'node:child_process';\nfs.writeFileSync('src/released.ts', 'export const r = 1;\\n');\nexecFileSync('git', ['add', 'src/released.ts']);\nexecFileSync('git', ['commit', '-m', 'done']);\n`,
        'utf8',
      );
      const waveSummary = await runExecutionWave(db, paths, config, {
        target: 'claude',
        concurrency: 1,
        autoMerge: true,
        commandOverride: `${process.execPath} ${workerScript}`,
      });
      expect(waveSummary.wavesExecuted[0]?.outcomes[0]?.status).toBe('completed');
      expect(fs.existsSync(path.join(repo, 'src/released.ts'))).toBe(true);
    } finally {
      db.close();
    }
  });
});
