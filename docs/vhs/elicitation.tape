# mcpc elicitation — connect --elicit, then a tool call that asks for a form and a browser step
#
#   cd docs/vhs && vhs elicitation.tape
#
# Needs demo-server.ts running as https://mcp.example.com, and an `xdg-open` (on macOS `open`)
# on PATH that fetches the URL, so that the browser step gets finished; see "Events and
# elicitation demo server" in skills/record-demo/SKILL.md.
# Width 1280 so the browser prompt fits on one line.

Output elicitation.gif

Require mcpc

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

# Hidden setup: fresh home, prompt styling.
Hide
Type 'export MCPC_HOME_DIR="$(mktemp -d)"'
Enter
Type 'export PS1="\[\e[1;38;2;25;230;77m\]$\[\e[0m\] \[\e[1;97m\]"'
Enter
Type "trap 'tput sgr0' DEBUG"
Enter
Type "clear"
Enter
Sleep 1500ms
Show

Type "mcpc connect mcp.example.com @example --elicit"
Sleep 300ms
Enter
Sleep 4500ms

Enter
Type "mcpc @example tools-call book-flight to:=Prague --timeout 10m"
Sleep 300ms
Enter
Sleep 3500ms

Type "Jane Doe"
Sleep 400ms
Enter
Sleep 1500ms
Type "2"
Sleep 400ms
Enter
Sleep 1500ms
Enter
Sleep 2500ms
Type "y"
Sleep 400ms
Enter
Sleep 3000ms
Type "y"
Sleep 400ms
Enter
Sleep 8000ms
