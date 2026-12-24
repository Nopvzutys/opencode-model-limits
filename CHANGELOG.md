# Changelog

All notable changes to this project will be documented in this file.

## 0.1.0 - Unreleased

- Initial release.
- Discover model metadata (context/input/output limits, display name,
  tool support, input/output modalities, and cost) from each
  OpenAI-compatible provider's `GET {baseURL}/models` and fill in the
  fields OpenCode's `discovery: { format: "openai" }` leaves at defaults.
- Add the `/model-limits` command to re-run discovery and report results.
- Refresh discovered metadata every 10 minutes.
