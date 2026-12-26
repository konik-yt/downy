const { COMMANDS, GLOBAL_OPTIONS } = require("./parse");

// The names `downy` can be typed as in PowerShell. Plain `downy` runs downy.ps1.
const TYPED_NAMES = ["downy", "downy.cmd", "downy.ps1"];

function psString(text) {
  return `'${text.replace(/'/g, "''")}'`;
}

function psList(names) {
  return `@(${names.map(psString).join(", ")})`;
}

function optionNames(options) {
  return options.flatMap((option) => option.names);
}

// The script holds every name itself, so pressing Tab never starts the CLI or the app.
// It stays plain ASCII: Windows PowerShell 5.1 may read it back in the wrong encoding.
function powershellScript() {
  const table = [...COMMANDS].map(([name, { options, args = [] }]) => {
    const takesValue = options.filter((option) => option.parse);
    return `    ${psString(name)} = @{ Options = ${psList(optionNames(options))}; `
      + `TakesValue = ${psList(optionNames(takesValue))}; Arguments = ${psList(args)} }`;
  });
  const globalTakesValue = GLOBAL_OPTIONS.filter((option) => option.parse);

  return `# Tab completion for the downy command in PowerShell.
Register-ArgumentCompleter -Native -CommandName ${psList(TYPED_NAMES)} -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $globalOptions = ${psList(optionNames(GLOBAL_OPTIONS))}
  $globalTakesValue = ${psList(optionNames(globalTakesValue))}
  $commands = [ordered]@{
${table.join("\n")}
  }

  # Read the words before the one being completed.
  $command = $null
  $argumentCount = 0
  $needsValue = $false
  $optionsEnded = $false
  foreach ($element in ($commandAst.CommandElements | Select-Object -Skip 1)) {
    if ($element.Extent.EndOffset -ge $cursorPosition) { break }
    $text = $element.Extent.Text
    if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
      # The value has no quotes around it, like the word downy gets.
      $text = $element.Value
    }
    if ($needsValue) {
      $needsValue = $false
    } elseif (-not $optionsEnded -and $text -eq '--') {
      $optionsEnded = $true
    } elseif (-not $optionsEnded -and $text -like '-?*') {
      $needsValue = $globalTakesValue -ccontains $text -or
        ($command -and $commands[$command].TakesValue -ccontains $text)
    } elseif (-not $command) {
      if (@($commands.Keys) -cnotcontains $text) { return }
      $command = $text
    } else {
      $argumentCount++
    }
  }

  # Printing nothing lets PowerShell complete file names, which suits a value such as --dir.
  if ($needsValue) { return }

  $names = @()
  if (-not $command) {
    $names += @($commands.Keys)
  } elseif ($argumentCount -eq 0) {
    $names += $commands[$command].Arguments
  }
  if (-not $optionsEnded) {
    if ($command) { $names += $commands[$command].Options }
    if ($command -or $wordToComplete) { $names += $globalOptions }
  }

  foreach ($name in $names) {
    if ($name.StartsWith($wordToComplete, [StringComparison]::OrdinalIgnoreCase)) {
      [System.Management.Automation.CompletionResult]::new($name, $name, 'ParameterValue', $name)
    }
  }
}`;
}

const SCRIPTS = { powershell: powershellScript };

function completionScript(shell) {
  return SCRIPTS[shell]();
}

module.exports = { completionScript };
