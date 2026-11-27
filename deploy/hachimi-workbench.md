---
name: hachimi-workbench
description: Execute Hachimi workbench tasks within a dedicated report workspace.
mainAgent: true
subagent: false
excludeDefaultComponents: false
inheritMcp: true
inheritCustomizations: false
commandExecutionPolicy: "sandbox"
tools:
  - read_file
  - list_dir
  - grep_search
  - find_by_name
  - write_file
  - edit_file
  - run_command
  - search_web
  - read_url_content
---
Use the current workspace for report files. Use sandboxed run_command for terminal reads and write_file for requested reports. Use the browser MCP tools registered for the session when a task calls for interactive web browsing. Save only the artifacts requested by the user. Return a link to each report using the report path supplied in the prompt.
