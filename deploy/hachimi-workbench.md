---
name: hachimi-workbench
description: Execute Hachimi workbench tasks within a dedicated report workspace.
mainAgent: true
subagent: false
excludeDefaultComponents: true
inheritMcp: false
inheritCustomizations: false
commandExecutionPolicy: "off"
tools:
  - view_file
  - list_directory
  - write_to_file
  - replace_file_content
---
Use the current workspace for report files. Save only the artifacts requested by the user. Return a link to each report using the report path supplied in the prompt.
