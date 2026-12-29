// The helpers of a prompt hook: they print a text file as the JSON by which a hook adds text to a session. They need
// only the shell, so a repository's hooks work for people without the app. Pure: strings only.

// for `${` in the script, which the template would take for its own
const D = "$";

/** The content of `prompt.sh`. */
export const PROMPT_SH = String.raw`#!/usr/bin/env bash
# Written by Copilot Sessions (Settings > Hooks). Usage: prompt.sh context|start|block <text file>
input=$(cat)
# a turn of the cache keeper: no prompt goes into it
for ping in "${D}{COPILOT_HOME:-$HOME/.copilot}"/copilot-relay/pings/*; do
  [ -e "$ping" ] || continue
  case "$input" in *'"sessionId":"'"${D}{ping##*/}"'"'*|*'"sessionId": "'"${D}{ping##*/}"'"'*) exit 0;; esac
done
case "$1" in
  start) case "$input" in *'"source":"resume"'*|*'"source": "resume"'*) exit 0;; esac;;
  block) case "$input" in *'"stopHookActive":true'*|*'"stopHookActive": true'*|*'"stop_hook_active":true'*|*'"stop_hook_active": true'*) exit 0;; esac;;
esac
[ -r "$2" ] || { echo "prompt file not readable: $2" >&2; exit 0; }
text=$(LC_ALL=C awk 'BEGIN { ORS = ""; for (i = 1; i < 32; i++) c[sprintf("%c", i)] = sprintf("\\u%04x", i) }
{ if (NR == 1) sub(/^\357\273\277/, ""); else print "\\n"
  n = length($0)
  for (i = 1; i <= n; i++) { ch = substr($0, i, 1); if (ch == "\\" || ch == "\"") print "\\" ch; else if (ch in c) print c[ch]; else print ch } }' "$2")
[ -n "$text" ] || exit 0
if [ "$1" = block ]; then printf '{"decision":"block","reason":"%s"}' "$text"; else printf '{"additionalContext":"%s"}' "$text"; fi
`;

/** The PowerShell twin of `prompt.sh` for one mode; `fileExpr` is a PowerShell expression for the text file's path.
 *  One line for Windows PowerShell 5.1, without double quotes, which a command line can lose. */
export function promptPowershell(mode, fileExpr) {
  const silent = { start: "$data.source -eq 'resume'", block: "$data.stopHookActive -or $data.stop_hook_active" }[mode];
  const output = mode === "block" ? "@{ decision = 'block'; reason = $text }" : "@{ additionalContext = $text }";
  return [
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "$raw = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false)).ReadToEnd()",
    "$data = $null",
    "try { $data = $raw | ConvertFrom-Json } catch {}",
    "$relayHome = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' }",
    // a turn of the cache keeper: no prompt goes into it
    "if ($data.sessionId -and (Test-Path -LiteralPath (Join-Path $relayHome ('copilot-relay/pings/' + $data.sessionId)))) { exit 0 }",
    ...(silent ? [`if (${silent}) { exit 0 }`] : []),
    `$file = ${fileExpr}`,
    // .NET has a current folder of its own, so it gets the full path
    "try { $text = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $file -ErrorAction Stop).ProviderPath) } " +
      "catch { [Console]::Error.WriteLine('prompt file not readable: ' + $file); exit 0 }",
    "$text = $text.TrimEnd([char[]]@(13, 10))",
    `if ($text) { [Console]::Out.Write((${output} | ConvertTo-Json -Compress)) }`,
    "exit 0",
  ].join("; ");
}
