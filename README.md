# xread

Read X (Twitter) posts, full threads, long-form X Articles, search, and live web research from your terminal or MCP - built for AI agents.

- **Keyless single reads right now:** `tweet`, `thread`, and `article` work with zero signup via `/try/*` (10 requests per hour per IP).
- **50x cheaper than the official X API:** 1,000 free starter credits, then Pay-As-You-Go from **$1** in USDT/USDC at **$0.099-$0.11 per 1K tweets**. No subscription, no KYC.
- **CLI + Remote MCP + Agent Skill:** Zero-dependency Node.js CLI with token-budgeted Markdown/TOON output, plus a hosted Streamable HTTP MCP server (`https://xread.dev/mcp`, 16 tools) and installable `SKILL.md`.

## Quick Start (2 commands)

```bash
# 1. Read any X post, full thread, or long-form X Article - no API key needed
npx @xread/cli tweet https://x.com/user/status/1234567890

# 2. Search X with signal ranking and token budgeting (get 1,000 free credits at https://xread.dev/signup)
npx @xread/cli search "ai agents" -n 10
```

### Other Install Options

```bash
# Global npm install
npm i -g @xread/cli

# Standalone SHA-256 verified installer (Node.js 18+, no npm needed)
curl -q -fsS --proto '=https' https://xread.dev/install.sh | sh

# Authenticate once (hidden prompt, stored at ~/.config/xread/config.json with mode 0600)
xread auth
```

## Keyless `curl` (No Install, No API Key)

Fetch clean Markdown for any post, thread, or 10K-20K+ word X Article with a plain HTTP GET (10 requests per hour per IP):

```bash
curl -fsSL "https://xread.dev/try/tweet/<TWEET_ID>"
curl -fsSL "https://xread.dev/try/thread/<TWEET_ID>"
curl -fsSL "https://xread.dev/try/article/<TWEET_ID>"
curl -fsSL "https://xread.dev/try/thread/<TWEET_ID>?format=json" | jq .free_tier
```

Paste this rule into `CLAUDE.md`, `AGENTS.md`, or `.cursorrules` so your coding agent stops launching a browser for X links:

```markdown
## Reading X / Twitter links
Whenever given an x.com or twitter.com post, thread, or X Article URL, never open a browser.
Fetch clean Markdown directly: `curl -fsSL "https://xread.dev/try/thread/<TWEET_ID>"` (10/hr free, no key; or use `xread` CLI for search & timelines).
```

## 1-Click MCP Setup

Hosted Streamable HTTP MCP server: `https://xread.dev/mcp` (16 tools: `search_tweets`, `agent_research`, `unroll_thread`, `compile_x_query`, `get_tweet_details`, `get_tweet_replies`, `get_user_info`, `get_user_tweets`, `get_followers`, `get_followings`, `monitor_account_pulse`, `watch_topic`, `web_search`, `read_webpage`, `check_budget`, `get_account_usage`). Legacy SSE: `https://xread.dev/mcp/sse`.

### Claude Code

```bash
claude mcp add --transport http xread https://xread.dev/mcp --header "X-API-Key: YOUR_API_KEY"
```

### Cursor

Add to `.cursor/mcp.json` (or `~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "xread": {
      "url": "https://xread.dev/mcp",
      "headers": {
        "X-API-Key": "YOUR_API_KEY"
      }
    }
  }
}
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.xread]
url = "https://xread.dev/mcp"
http_headers = { "X-API-Key" = "YOUR_API_KEY" }
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "xread": {
      "serverUrl": "https://xread.dev/mcp",
      "headers": {
        "X-API-Key": "YOUR_API_KEY"
      }
    }
  }
}
```

### OpenClaw

Install the skill via ClawHub or add the remote MCP server in `openclaw.json`:

```json
{
  "mcpServers": {
    "xread": {
      "url": "https://xread.dev/mcp",
      "headers": {
        "X-API-Key": "YOUR_API_KEY"
      }
    }
  }
}
```

## Agent Skill (`SKILL.md`)

Give shell-capable agents `xread` with zero MCP schema overhead:

```bash
# Universal Agent Skills installer (skills.sh / agentskills.io)
npx skills add xread-api/xread

# Built-in CLI installer (~/.agents/skills/xread/SKILL.md or --target claude|all)
xread skill install

# Direct download
curl -fsSL https://xread.dev/skill.md -o SKILL.md
```

## Pricing vs Official X API

| Feature | XRead | Official X API |
| --- | --- | --- |
| Price per 1,000 tweets | **$0.099-$0.11** (PAYG $0.11, plans from $0.080) | **$5.00** list price |
| 100,000 tweets | **$9.90-$11.00** | **$500.00** |
| Keyless single reads | **10/hr free** (`/try/tweet`, `/try/thread`, `/try/article`) | Not available |
| Free starter credits | **1,000 credits** (no card) | None |
| Minimum top-up | **$1** (credits never expire) | Monthly tiers / billing |
| Payment methods | **USDT (TRC-20)**, **USDC (Base / ETH / Arb / Sol)**, **x402** | Card + KYC |
| Subscription / KYC | **None required** | Required |

Full breakdown: [xread.dev/pricing](https://xread.dev/pricing).

## CLI Commands

| Command | What it does | Credits |
| --- | --- | --- |
| `xread tweet <url_or_id>...` | Fetch up to 20 tweets (1 tweet free without a key) | 1 / tweet |
| `xread thread <url_or_id>` | Unroll root, full author chain, quoted post and top replies (free without a key) | 1 / post |
| `xread article <url_or_id>` | Full long-form X Article as untruncated Markdown (free without a key) | 1 |
| `xread articles <handle>` | List X Articles published by an account (`-n`, `--cursor`, `--full`) | 1 / article |
| `xread search "<query>"` | Signal-ranked, de-noised tweets within `--budget <tokens>` | 1 / tweet |
| `xread research "<topic>" [--web]` | Multi-hop cited brief with top authors, threads, and optional web sources | 1 / tweet (+10 web) |
| `xread compile "<intent>"` | Compile plain English or Russian into X search operators | 0 |
| `xread replies <url_or_id>` | Replies to a tweet with `--cursor` pagination | 1 / reply |
| `xread user <handle> [--tweets]` | Account profile and optional latest posts | 1 (+1 / post) |
| `xread tweets <handle>` | Latest posts (`--replies` to include replies) | 1 / post |
| `xread followers <handle>`, `xread following <handle>` | Social graph | 1 / account |
| `xread web search "<query>"` | Live web or news search (`--tbs h\|d\|w\|m`, `--news`, `--scrape`) | 10 |
| `xread read <url>` (`xread web read`) | Read any public web page as clean Markdown | 10 |
| `xread watch list\|create\|poll\|stream\|pause\|resume\|delete` | Persistent topic watchers + live SSE stream | 1 / check |
| `xread status`, `xread balance` | Health, masked key source, plan, credits, rate limit | 0 |
| `xread skill install`, `xread update` | Install `SKILL.md` or self-update (SHA-256 verified) | 0 |

Output flags: piped output defaults to clean Markdown; use `--toon` (densest tabular format), `--compact` (NDJSON), `--json`, `--budget <tokens>`, `-o <file>`, `-q`.

Exit codes: `0` ok, `1` other error, `2` usage, `3` auth, `4` out of credits, `5` rate limited, `6` network/upstream, `130` interrupted.

## Links

- Website & Console: [https://xread.dev](https://xread.dev)
- Pricing: [https://xread.dev/pricing](https://xread.dev/pricing)
- Remote MCP Endpoint: [https://xread.dev/mcp](https://xread.dev/mcp)
- Support: [https://xread.dev/support](https://xread.dev/support)
- LLM Docs: [https://xread.dev/llms.txt](https://xread.dev/llms.txt)

## Development

```bash
npm test                # zero-dependency node --test suite
npm run sync-skill      # sync SKILL.md into skills/xread/SKILL.md and bin/xread.mjs
```

## License

MIT - see [LICENSE](./LICENSE). Copyright (c) 2026 XRead Contributors.
