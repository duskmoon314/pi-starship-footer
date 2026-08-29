# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-08-29

Initial release.

### Added

- Two-line starship footer:
  - Line 1: token stats (↑↓/CR/CW/cache-hit), context usage, cost | session time, model [thinking] (provider)
  - Line 2: directory, git branch/status, detected languages (node/python/rust)
- 25+ environment variables bridging pi session state to starship
- Config search order: `<cwd>/.pi/` → `~/.pi/` → bundled `<extension-dir>/`
- Debounced async starship rendering with cached sync `render()`
- Empty env vars are unset (not blanked) so starship hides their modules entirely
- Warning (with install instructions) when starship is not installed; pi's default footer is kept
- Commands: `/starship-footer`, `/starship-footer-reload`
