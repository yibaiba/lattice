export type CompletionShell = 'zsh' | 'bash' | 'pwsh';

const TOP_LEVEL_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['init', 'Initialize Lattice in the current repository'],
  ['start', 'Start work: claim a task ID or create & claim a scoped L1 task'],
  ['done', 'Finish work: run gate, submit, archive (L1), and save session memory'],
  ['undo', 'Preview or reversibly restore the latest safety/gate checkpoint'],
  ['next', 'Show single highest-priority next action'],
  ['status', 'Show repo or cross-repo status'],
  ['mode', 'Toggle AIMD harness mode (auto|quiet|strict)'],
  ['route', 'Manage L1/L2 worker & Ollama routing'],
  ['brief', 'Generate surgical worker briefing pack'],
  ['spec', 'Manage Living Specs & Change Specs'],
  ['task', 'Create, claim, release, cancel & manage tasks'],
  ['plan', 'Preview and apply batch YAML task DAGs'],
  ['wave', 'Plan and run parallel worktree waves'],
  ['merge-queue', 'Rebase, gate, and merge finished task branches'],
  ['gate', 'Run 7-in-1 deterministic gate or manage gate commands'],
  ['ground', 'Verify file/symbol/heading refs before coding'],
  ['submit', 'Submit gated task for review or completion'],
  ['review', 'Record cross-model review verdict'],
  ['verify', 'Record independent verification verdict'],
  ['archive', 'Merge spec delta and archive completed task'],
  ['explain', 'Generate intent-level review brief or PR markdown'],
  ['pr', 'Export GitHub/GitLab PR description with audit trail'],
  ['handoff', 'Emit compact task handoff packet'],
  ['finish', 'Record session completion note'],
  ['mem', 'Search, set facts, record lessons & graduate rules'],
  ['map', 'Show symbol repo map'],
  ['slice', 'Extract exact symbol or markdown section'],
  ['blast', 'Compute downstream blast radius'],
  ['run', 'Run command inside SQLite FTS5 log sandbox'],
  ['log', 'Search or read captured command logs'],
  ['wt', 'Manage isolated Git worktrees'],
  ['lock', 'Acquire, renew, or release atomic TTL locks'],
  ['ckpt', 'Create, list, or prune invisible checkpoints'],
  ['diff', 'Show diff since checkpoint'],
  ['replay', 'Replay flight-recorder timeline with anomalies'],
  ['fork', 'Fork dead-end branch back to clean checkpoint'],
  ['rollback', 'Restore working tree to checkpoint'],
  ['relay', 'Cross-model headless handoff relay'],
  ['arena', 'Multi-model isolated worktree race'],
  ['pack', 'List, scan, add, or apply rule packs'],
  ['skill', 'List, add, or remove external skills'],
  ['doctor', 'Run repo diagnostics and auto-repairs'],
  ['stats', 'Show ROI & token-saving telemetry'],
  ['sync', 'Sync stream.jsonl with local SQLite state'],
  ['hook', 'Run or test client hook adapter'],
  ['ui', 'Start local War Room Control Plane'],
  ['mcp', 'Start stdio MCP server'],
  ['upgrade', 'Upgrade repo configs or Lattice installation'],
  ['self-update', 'Update global Lattice installation from upstream'],
  ['uninstall', 'Remove Lattice managed client files non-destructively'],
  ['completion', 'Generate shell completion script (zsh|bash|pwsh)'],
];

const SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  task: [
    'create',
    'list',
    'ready',
    'show',
    'claim',
    'release',
    'cancel',
    'reap',
    'step',
    'transition',
  ],
  spec: ['init', 'bootstrap', 'list', 'show', 'sync', 'validate', 'ready', 'blast', 'stale'],
  gate: ['list', 'add', 'rm'],
  plan: ['preview', 'apply'],
  wave: ['plan', 'run', 'status', 'resume', 'cancel'],
  mode: ['auto', 'quiet', 'strict'],
  route: ['show', 'set', 'add-driver', 'remove-driver', 'reset'],
  mem: [
    'search',
    'recall',
    'note',
    'lesson',
    'graduate',
    'inoculate',
    'set',
    'facts',
    'timeline',
    'get',
    'export',
    'compact',
    'stale',
  ],
  log: ['search', 'read'],
  wt: ['create', 'list', 'clean'],
  lock: ['acquire', 'renew', 'release', 'list'],
  arena: ['run', 'pick'],
  pack: ['list', 'apply', 'add', 'scan'],
  skill: ['list', 'add', 'remove'],
  hook: ['test', 'session_start', 'pre_tool', 'post_tool', 'subagent_start', 'pre_compact', 'stop'],
  completion: ['zsh', 'bash', 'pwsh'],
};

export function renderShellCompletion(shell: CompletionShell): string {
  const topNames = TOP_LEVEL_COMMANDS.map(([c]) => c);

  if (shell === 'bash') {
    const subCases = Object.entries(SUBCOMMANDS)
      .map(
        ([cmd, subs]) =>
          `      ${cmd}) COMPREPLY=( $(compgen -W "${subs.join(' ')}" -- "$cur") ); return 0 ;;`,
      )
      .join('\n');

    return `# Lattice Bash completion — load via: eval "$(lt completion bash)"
_lattice_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${topNames.join(' ')} --cwd --json --version --help" -- "$cur") )
    return 0
  fi

  cmd="\${COMP_WORDS[1]}"
  if [[ "$cmd" == "--cwd" && $COMP_CWORD -ge 3 ]]; then
    cmd="\${COMP_WORDS[3]}"
  elif [[ "$cmd" == "--json" && $COMP_CWORD -ge 2 ]]; then
    cmd="\${COMP_WORDS[2]}"
  fi

  if [[ $COMP_CWORD -eq 2 ]]; then
    case "$cmd" in
${subCases}
    esac
  fi

  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "--json --cwd --help --dry-run --force --all" -- "$cur") )
    return 0
  fi
}
complete -F _lattice_completions lt
complete -F _lattice_completions lattice
`;
  }

  if (shell === 'zsh') {
    const topSpecs = TOP_LEVEL_COMMANDS.map(
      ([c, d]) => `    '${c}:${d.replace(/'/g, "'\\''")}'`,
    ).join('\n');
    const subCases = Object.entries(SUBCOMMANDS)
      .map(
        ([cmd, subs]) =>
          `        ${cmd})\n          _values 'subcommand' ${subs.map((s) => `'${s}'`).join(' ')}\n          ;;`,
      )
      .join('\n');

    return `#compdef lt lattice
# Lattice Zsh completion — load via: eval "$(lt completion zsh)"
_lattice_complete() {
  local -a commands
  commands=(
${topSpecs}
  )

  _arguments -C \\
    '--cwd[Working directory override]:directory:_files -/' \\
    '--json[Output machine-readable JSON]' \\
    '(-V --version)'{-V,--version}'[Show version]' \\
    '(-h --help)'{-h,--help}'[Show help]' \\
    '1:command:->cmd' \\
    '*::arg:->args'

  case $state in
    cmd)
      _describe 'command' commands
      ;;
    args)
      case $words[1] in
${subCases}
      esac
      ;;
  esac
}
compdef _lattice_complete lt lattice
`;
  }

  // PowerShell (pwsh)
  const topList = TOP_LEVEL_COMMANDS.map(
    ([c, d]) => `    [pscustomobject]@{ Name = '${c}'; Tip = '${d.replace(/'/g, "''")}' }`,
  ).join('\n');
  const subEntries = Object.entries(SUBCOMMANDS)
    .map(([cmd, subs]) => `    '${cmd}' = @(${subs.map((s) => `'${s}'`).join(', ')})`)
    .join('\n');

  return `# Lattice PowerShell completion — load via: lt completion pwsh | Out-String | Invoke-Expression
$script:LatticeTopCommands = @(
${topList}
)
$script:LatticeSubCommands = @{
${subEntries}
}
$script:LatticeCompleter = {
  param($wordToComplete, $commandAst, $cursorPosition)
  $tokens = @($commandAst.CommandElements | ForEach-Object { $_.Extent.Text })
  $count = $tokens.Count
  if ($wordToComplete -eq '') { $count += 1 }
  if ($count -le 2) {
    $script:LatticeTopCommands | Where-Object { $_.Name -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_.Name, $_.Name, 'ParameterValue', $_.Tip)
    }
    return
  }
  $cmd = $tokens[1]
  if ($count -eq 3 -and $script:LatticeSubCommands.ContainsKey($cmd)) {
    $script:LatticeSubCommands[$cmd] | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
      [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', "$cmd $_")
    }
  }
}
Register-ArgumentCompleter -Native -CommandName @('lt', 'lattice') -ScriptBlock $script:LatticeCompleter
`;
}
