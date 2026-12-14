import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
import {
  detectRepoProfile,
  initProject,
  listInstalledSkills,
  scanRepoForRulePack,
} from '@lattice/adapters';
import {
  computeBlastRadius,
  detectStackTags,
  loadConfig,
  openStateDb,
  queryRepoMap,
  resolveRepoPaths,
  scanContentForLaziness,
  sliceReference,
} from '@lattice/core';

const tempDirs: string[] = [];
const BIN_PATH = path.resolve(import.meta.dirname, '../../packages/cli/dist/bin.js');

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
    },
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Polyglot Language Primitives & Pluggable External Packs / Skills', () => {
  it('supports Java/Spring Boot (Maven), Go, Rust, C#, and Flutter detection, symbol indexing, JVM blast radius, and polyglot anti-laziness', () => {
    // 1. Java / Spring Boot (Maven + wrapper)
    const javaRepo = makeTempDir('lattice-java-sb-');
    git(javaRepo, ['init', '-b', 'main']);
    fs.writeFileSync(
      path.join(javaRepo, 'pom.xml'),
      `<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>\n`,
    );
    fs.writeFileSync(path.join(javaRepo, 'mvnw'), '#!/bin/sh\n');
    fs.mkdirSync(path.join(javaRepo, 'src/main/java/com/acme/billing'), { recursive: true });
    fs.mkdirSync(path.join(javaRepo, 'src/test/java/com/acme/billing'), { recursive: true });
    fs.writeFileSync(
      path.join(javaRepo, 'src/main/java/com/acme/billing/TaxService.java'),
      `package com.acme.billing;

public class TaxService {
  public int calculateTax(int cents) {
    return cents / 10;
  }
}
`,
    );
    fs.writeFileSync(
      path.join(javaRepo, 'src/main/java/com/acme/billing/OrderController.java'),
      `package com.acme.billing;

import com.acme.billing.TaxService;

public class OrderController {
  private final TaxService taxService;
  public OrderController(TaxService taxService) { this.taxService = taxService; }
}
`,
    );
    fs.writeFileSync(
      path.join(javaRepo, 'src/test/java/com/acme/billing/TaxServiceTest.java'),
      `package com.acme.billing;

import com.acme.billing.TaxService;

public class TaxServiceTest {
  public void testTax() {}
}
`,
    );
    git(javaRepo, ['add', '.']);
    git(javaRepo, ['commit', '-m', 'init spring boot']);

    const javaProfile = detectRepoProfile(javaRepo);
    expect(javaProfile.ecosystem).toBe('java');
    expect(javaProfile.packageManager).toBe('maven');
    expect(javaProfile.suggestedCommands[0]?.cmd).toBe('./mvnw test');

    const javaStacks = detectStackTags(javaRepo);
    expect(javaStacks).toContain('java');
    expect(javaStacks).toContain('maven');
    expect(javaStacks).toContain('spring-boot');

    const javaScan = scanRepoForRulePack(javaRepo);
    expect(javaScan.pack.rules.some((r) => r.id === 'scan-java-no-runtime-exec')).toBe(true);
    expect(javaScan.pack.forbiddenPaths).toContain('**/application-prod*.yml');
    expect(javaScan.recommendedSkills.some((s) => s.stack === 'spring-boot')).toBe(true);

    initProject({ cwd: javaRepo, targets: ['claude'], auto: true, actor: 'dev' });
    const javaPaths = resolveRepoPaths(javaRepo);
    const javaCfg = loadConfig(javaPaths);
    const db = openStateDb(javaPaths.stateDbPath);
    try {
      const mapText = queryRepoMap(db, javaRepo, { query: 'TaxService' }).text;
      expect(mapText).toContain('TaxService.java');
      expect(mapText).toContain('calculateTax');

      const sliced = sliceReference(
        javaRepo,
        'src/main/java/com/acme/billing/TaxService.java#calculateTax',
      );
      expect(sliced.found).toBe(true);
      expect(sliced.content).toContain('return cents / 10;');

      const blast = computeBlastRadius(
        db,
        javaPaths,
        javaCfg,
        'src/main/java/com/acme/billing/TaxService.java',
      );
      expect(blast.impactedFiles.some((f) => f.file.endsWith('OrderController.java'))).toBe(true);
      expect(
        blast.impactedFiles.some((f) => f.file.endsWith('TaxServiceTest.java') && f.isTest),
      ).toBe(true);
    } finally {
      db.close();
    }

    // Polyglot anti-laziness checks across Java, Go, Rust, and C#
    const javaStub = scanContentForLaziness(
      'src/main/java/com/acme/Foo.java',
      'public void run() { throw new UnsupportedOperationException("todo"); }\n',
      javaCfg,
      { mode: 'gate' },
    );
    expect(javaStub.issues.some((i) => i.ruleId === 'no-lazy-stub')).toBe(true);

    const javaDisabled = scanContentForLaziness(
      'src/test/java/com/acme/FooTest.java',
      '@Disabled\npublic void testA() {}\n',
      javaCfg,
      { mode: 'gate' },
    );
    expect(javaDisabled.issues.some((i) => i.ruleId === 'no-skipped-test')).toBe(true);

    const goSkip = scanContentForLaziness(
      'pkg/tax_test.go',
      'func TestTax(t *testing.T) { t.Skip("later") }\n',
      javaCfg,
      { mode: 'gate' },
    );
    expect(goSkip.issues.some((i) => i.ruleId === 'no-skipped-test')).toBe(true);

    const rustIgnore = scanContentForLaziness(
      'src/lib.rs',
      '#[allow(warnings)]\n#[ignore]\nfn test_it() {}\n',
      javaCfg,
      { mode: 'gate' },
    );
    expect(rustIgnore.issues.some((i) => i.ruleId === 'no-blanket-warning-suppress')).toBe(true);
    expect(rustIgnore.issues.some((i) => i.ruleId === 'no-skipped-test')).toBe(true);

    const csStub = scanContentForLaziness(
      'Services/PayService.cs',
      'public void Charge() { throw new NotImplementedException(); }\n',
      javaCfg,
      { mode: 'gate' },
    );
    expect(csStub.issues.some((i) => i.ruleId === 'no-lazy-stub')).toBe(true);

    // 2. Go (Gin), Rust (Axum), C# (.NET), and Flutter detection + external skill suggestions
    const goRepo = makeTempDir('lattice-go-gin-');
    fs.writeFileSync(
      path.join(goRepo, 'go.mod'),
      'module example.com/api\nrequire github.com/gin-gonic/gin v1.10.0\n',
    );
    expect(detectRepoProfile(goRepo).ecosystem).toBe('go');
    expect(scanRepoForRulePack(goRepo).recommendedSkills.some((s) => s.stack === 'go')).toBe(true);

    const rustRepo = makeTempDir('lattice-rust-axum-');
    fs.writeFileSync(
      path.join(rustRepo, 'Cargo.toml'),
      '[package]\nname = "srv"\n[dependencies]\naxum = "0.8"\ntokio = "1"\n',
    );
    expect(detectRepoProfile(rustRepo).ecosystem).toBe('rust');
    expect(detectStackTags(rustRepo)).toContain('axum');
    expect(scanRepoForRulePack(rustRepo).recommendedSkills.some((s) => s.stack === 'rust')).toBe(
      true,
    );

    const csRepo = makeTempDir('lattice-cs-dotnet-');
    fs.writeFileSync(
      path.join(csRepo, 'Billing.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>\n',
    );
    expect(detectRepoProfile(csRepo).ecosystem).toBe('dotnet');
    expect(detectRepoProfile(csRepo).suggestedCommands[0]?.cmd).toBe('dotnet test');
    expect(detectStackTags(csRepo)).toContain('aspnet');

    const flutterRepo = makeTempDir('lattice-flutter-');
    fs.writeFileSync(
      path.join(flutterRepo, 'pubspec.yaml'),
      'name: mobile_app\ndependencies:\n  flutter:\n    sdk: flutter\n',
    );
    expect(detectRepoProfile(flutterRepo).suggestedCommands[0]?.cmd).toBe('flutter test');
    expect(detectStackTags(flutterRepo)).toContain('flutter');
  });

  it('installs external Rule Packs (`lt pack add`) and external Skills (`lt skill add|list|remove`) from localhost URLs without bloating core', async () => {
    const repo = makeTempDir('lattice-pluggable-');
    git(repo, ['init', '-b', 'main']);
    fs.writeFileSync(
      path.join(repo, 'pom.xml'),
      '<project><dependencies><dependency><artifactId>spring-boot-starter</artifactId></dependency></dependencies></project>\n',
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    initProject({ cwd: repo, targets: ['claude', 'pi'], auto: true, actor: 'dev' });

    let baseUrl = '';
    const server = http.createServer((req, res) => {
      if (req.url === '/java-springboot-team.yaml') {
        res.writeHead(200, { 'Content-Type': 'text/yaml' });
        res.end(`name: java-springboot-team
description: External team Spring Boot rules
tags: [java, spring-boot]
forbiddenPaths:
  - "**/secrets-override.yml"
recommendedSkills:
  - name: spring-boot-guide
    source: ${baseUrl}/SKILL.md
    description: Spring Boot 3 best practices
rules:
  - id: ext-sb-no-field-autowired
    when: pre_edit
    paths: ["src/main/**/*.java"]
    forbidRegex: "@Autowired\\\\s+private"
    action: warn
    message: Prefer constructor injection over @Autowired field injection.
`);
        return;
      }
      if (req.url === '/SKILL.md') {
        res.writeHead(200, { 'Content-Type': 'text/markdown' });
        res.end(`---
name: spring-boot-guide
description: External Spring Boot 3 engineering skill installed on demand.
---

# Spring Boot 3 Guide
Always prefer constructor injection and transactional boundaries at service layer.
`);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const runCliAsync = async (args: string[]) => {
        try {
          const { stdout, stderr } = await execFileAsync(process.execPath, [BIN_PATH, ...args], {
            encoding: 'utf8',
          });
          return { status: 0, stdout, stderr };
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string };
          return {
            status: typeof e.code === 'number' ? e.code : 1,
            stdout: e.stdout ?? '',
            stderr: e.stderr ?? '',
          };
        }
      };

      // 1. Install external Rule Pack via HTTP URL and apply into lattice.yaml
      const packAdd = await runCliAsync([
        '--cwd',
        repo,
        'pack',
        'add',
        `${baseUrl}/java-springboot-team.yaml`,
        '--apply',
      ]);
      expect(packAdd.status, packAdd.stderr).toBe(0);
      expect(packAdd.stdout).toContain('Installed rule pack');
      expect(packAdd.stdout).toContain('Recommended companion skills:');
      expect(packAdd.stdout).toContain(`lt skill add ${baseUrl}/SKILL.md`);

      const paths = resolveRepoPaths(repo);
      expect(fs.existsSync(path.join(paths.latticeDir, 'packs', 'java-springboot-team.yaml'))).toBe(
        true,
      );
      expect(loadConfig(paths).rules.some((r) => r.id === 'ext-sb-no-field-autowired')).toBe(true);

      // 2. Install external Skill via HTTP URL across all active client dirs (.agents, .claude, .pi)
      const skillAdd = await runCliAsync(['--cwd', repo, 'skill', 'add', `${baseUrl}/SKILL.md`]);
      expect(skillAdd.status, skillAdd.stderr).toBe(0);
      expect(fs.existsSync(path.join(repo, '.agents/skills/spring-boot-guide/SKILL.md'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(repo, '.claude/skills/spring-boot-guide/SKILL.md'))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(repo, '.pi/skills/spring-boot-guide/SKILL.md'))).toBe(true);

      // 3. `lt skill list` distinguishes builtin vs external skills
      const skills = listInstalledSkills(repo);
      expect(skills.some((s) => s.name === 'lattice-dev' && s.builtin)).toBe(true);
      expect(skills.some((s) => s.name === 'spring-boot-guide' && !s.builtin)).toBe(true);

      // Built-in Lattice skills are protected from accidental removal
      const badRm = await runCliAsync(['--cwd', repo, 'skill', 'remove', 'lattice-dev']);
      expect(badRm.status).not.toBe(0);
      expect(badRm.stderr).toContain('Refusing to remove built-in Lattice skill');

      // 4. Clean removal across all client skill roots
      const skillRm = await runCliAsync(['--cwd', repo, 'skill', 'remove', 'spring-boot-guide']);
      expect(skillRm.status, skillRm.stderr).toBe(0);
      expect(fs.existsSync(path.join(repo, '.agents/skills/spring-boot-guide'))).toBe(false);
      expect(fs.existsSync(path.join(repo, '.claude/skills/spring-boot-guide'))).toBe(false);
      expect(fs.existsSync(path.join(repo, '.pi/skills/spring-boot-guide'))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
