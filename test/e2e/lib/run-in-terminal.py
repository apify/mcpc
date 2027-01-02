#!/usr/bin/env python3
"""Run a command in a terminal and answer its prompts.

Usage: run-in-terminal.py STDOUT_FILE [EXPECT SEND]... -- COMMAND [ARG]...

The command gets a pty as stdin and stderr, and STDOUT_FILE as stdout. For each pair, waits
until the terminal shows EXPECT (after whatever the previous pair matched), then types SEND
and Enter. SEND can also be <ctrl-c>, <ctrl-d> or <esc>. Typing only on demand matters:
readline drops lines that arrive while no question is open.

Prints what the terminal showed, without escape sequences, and exits with the exit code of
the command, or with 99 when an expected text does not appear within TIMEOUT_SECS.
"""

import os
import pty
import re
import select
import signal
import sys
import time

TIMEOUT_SECS = 30
KEYS = {"<ctrl-c>": b"\x03", "<ctrl-d>": b"\x04", "<esc>": b"\x1b"}
ESCAPE_SEQUENCE = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]")


def main():
    split = sys.argv.index("--")
    stdout_file = sys.argv[1]
    dialog = sys.argv[2:split]
    command = sys.argv[split + 1 :]
    steps = list(zip(dialog[::2], dialog[1::2]))

    pid, terminal = pty.fork()
    if pid == 0:
        stdout = os.open(stdout_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.dup2(stdout, 1)
        os.execvp(command[0], command)

    shown = b""
    matched = 0
    deadline = time.monotonic() + TIMEOUT_SECS
    while True:
        if time.monotonic() > deadline:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            finish(shown, 99, f"timed out waiting for {steps[0][0]!r}" if steps else "timed out")
        readable, _, _ = select.select([terminal], [], [], 0.1)
        if readable:
            try:
                data = os.read(terminal, 65536)
            except OSError:  # Linux reports the end of the pty as an error
                data = b""
            if not data:
                break
            shown = ESCAPE_SEQUENCE.sub(b"", shown + data)
        if steps:
            at = shown.find(steps[0][0].encode(), matched)
            if at >= 0:
                expected, send = steps.pop(0)
                matched = at + len(expected.encode())
                os.write(terminal, KEYS.get(send, send.encode() + b"\r"))
                deadline = time.monotonic() + TIMEOUT_SECS

    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    if steps:
        finish(shown, 99, f"ended with exit code {code} before {steps[0][0]!r} was shown")
    finish(shown, code)


def finish(shown, code, problem=None):
    sys.stdout.write(shown.decode(errors="replace").replace("\r\n", "\n"))
    if problem:
        sys.stdout.write(f"\n[run-in-terminal: {problem}]\n")
    sys.stdout.flush()
    os._exit(code if code >= 0 else 128 - code)


main()
