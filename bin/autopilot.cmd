@echo off
rem P2 (B1): `autopilot` for cmd/PowerShell while the Claude Code plugin is enabled (plugin bin/ directory).
node "%~dp0..\plugin\bin\autopilot-mcp.mjs" cli %*
