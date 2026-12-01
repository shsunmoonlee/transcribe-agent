# transcribe.so for Claude

The transcribe.so plugin for Claude turns YouTube videos, podcast episodes,
media links and local files into speaker-labelled, timestamped transcripts
with chapters, cited Q&A, subtitles and captioned clips.

This branch (`claude-directory`) holds only the Claude plugin, exactly as the
Claude plugin directory reads it. Other agent integrations live on `main`.

## What is inside

- `.mcp.json`: the hosted transcribe.so MCP server at
  `https://transcribe.so/mcp` (streamable HTTP). Nothing runs locally: no
  hooks, no scripts, no package downloads.
- `skills/transcribe-audio`: start a transcription from a link or a local file.
- `skills/get-transcript`: read transcripts, subtitles, timestamps, clips and
  cited Q&A.
- `commands/transcribe.md`: `/transcribe <url-or-file> [what you want back]`.

## Install and connect

1. Install **transcribe.so** from the plugin directory in Claude, Cowork or
   Claude Code. In Claude Code you can also install it from this repository's
   marketplace, which installs the version on `main`:

   ```
   /plugin marketplace add shsunmoonlee/transcribe-agent
   /plugin install transcribe-so@transcribe-agent
   ```
2. Connect it once:
   - Claude apps and Cowork: open https://claude.ai/customize/connectors,
     choose transcribe.so and click Connect.
   - Claude Code: run `/mcp`, choose `transcribe-so` and sign in.
3. Ask Claude to transcribe a link, for example:
   `/transcribe https://www.youtube.com/watch?v=...`

Sign-in happens in the browser on transcribe.so (OAuth).

## Links

- Developer docs: https://transcribe.so/developers/docs
- Support: https://transcribe.so/contact
- Privacy policy: https://transcribe.so/privacy-policy
- Terms of service: https://transcribe.so/terms-of-service

## License

MIT
