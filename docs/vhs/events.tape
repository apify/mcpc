# mcpc events — MCP Events extension (events-list / events-get / events-stream / events-poll)
#
#   cd docs/vhs && vhs events.tape
#
# Needs demo-server.ts running as https://mcp.example.com, which finishes a CI build every
# 1.2 seconds; see "Events and elicitation demo server" in skills/record-demo/SKILL.md.
# Width 1280 so the events-get examples fit on one line.

Output events.gif

Require mcpc
Require jq

Set Shell           "bash"
Set FontFamily      "JetBrains Mono"
Set FontSize        16
Set Width           1280
Set Height          700
Set Padding         20
Set TypingSpeed     40ms
Set Theme           "Catppuccin Mocha"
Set WindowBar       Colorful
Set WindowBarSize   32
Set BorderRadius    8
Set CursorBlink     true
Set Framerate       24

# Hidden setup: fresh home, prompt styling, connect a session.
Hide
Type 'export MCPC_HOME_DIR="$(mktemp -d)"'
Enter
Type 'export PS1="\[\e[1;38;2;25;230;77m\]$\[\e[0m\] \[\e[1;97m\]"'
Enter
Type "trap 'tput sgr0' DEBUG"
Enter
Type 'mcpc connect mcp.example.com @ci >/dev/null 2>&1 || true'
Enter
Sleep 7000ms
Type "clear"
Enter
Sleep 1500ms
Show

Type "mcpc @ci events-list"
Sleep 300ms
Enter
Sleep 3500ms

Enter
Type "mcpc @ci events-get build.finished"
Sleep 300ms
Enter
Sleep 4500ms

Enter
Type "mcpc @ci events-stream build.finished branch:=main"
Sleep 300ms
Enter
Sleep 9500ms
Ctrl+C
Sleep 2500ms

Enter
Type "CURSOR=$(mcpc --json @ci events-poll build.finished | jq -r .cursor)"
Sleep 300ms
Enter
Sleep 5000ms

Enter
Type 'mcpc @ci events-poll build.finished --cursor "$CURSOR"'
Sleep 300ms
Enter
Sleep 5000ms
