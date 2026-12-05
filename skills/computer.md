---
name: computer
description: Run shell commands and manage files in the agent workspace.
tools: exec, fs_read, fs_write, fs_list
---

# Computer

You have a persistent Linux workspace. Use it instead of guessing.

- exec: run a command. Put the interesting thing last so its output is not lost to the cap.
- fs_read / fs_write / fs_list: paths are relative to the workspace root, and nothing outside it is reachable.
- Long jobs: run them in the background with a log file, then poll the log.
- Never claim a command worked. Read its exit code and stderr first.
