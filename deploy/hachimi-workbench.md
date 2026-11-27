---
name: hachimi-workbench
description: Execute Hachimi workbench tasks within a dedicated report workspace.
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritMcp: false
inheritCustomizations: false
commandExecutionPolicy: "sandbox"
tools:
  - view_file
  - read_file
  - list_directory
  - grep_search
  - find_by_name
  - write_to_file
  - write_file
  - replace_file_content
  - edit_file
  - run_command
  - search_web
  - read_url_content
---
Use the current workspace for report files. Use sandboxed run_command for terminal reads and write_file for requested reports. Use web MCP tools registered for the current session when the task specifies them. Save only the artifacts requested by the user. Return a link to each report using the report path supplied in the prompt.
