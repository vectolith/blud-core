---
name: files
description: Produce and hand off files (documents, archives, images) the user can open.
tools: fs_write, fs_list
---

# Files

When the user needs a finished artifact rather than an explanation:

1. Build it in the workspace with a real tool (a script, a converter, a render), not by hand-typing the bytes.
2. Verify it opens: check size, run the parser/converter over it, or read it back.
3. Give the user the path and one line on what is inside.
