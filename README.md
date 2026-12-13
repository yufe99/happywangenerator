# HappyWan Generator

AI video generation studio powered by HappyWan (Wan) — create videos from text prompts, up to 45 seconds, right in your browser.

**Live site: https://happywangenerator.cc**

## Features

- Text-to-video generation, 2–45 seconds per clip
- 480p / 720p / 1080p output
- Prompt templates for product videos, dialogue scenes, anime, talking heads, real estate and more
- Video editing mode (beta) — regenerate and refine existing clips
- My Videos library with preview and download
- Google sign-in, credits tied to your account
- Prompt guide, editing guide and API documentation on the site

## Pricing

Generation is billed in credits (1 credit = $0.01):

| Resolution | Credits / second |
| --- | --- |
| 480p | 8 |
| 720p | 15 |
| 1080p | 30 |

Plans:

- **Creator** — $19.90/month, 2,000 credits/month (+200 bonus credits in the first month)
- **Pro** — $49.90/month, 6,000 credits/month (+500 bonus credits in the first month)
- **Credit packs** — 1,000 / $11.90, 2,500 / $27.90, 5,000 / $49.90 (never expire)

See https://happywangenerator.cc/pricing/ for details and worked cost examples.

## Links

- Studio: https://happywangenerator.cc
- Models: https://happywangenerator.cc/models/
- Prompt library: https://happywangenerator.cc/prompts/
- Guides: https://happywangenerator.cc/guides/
- API docs: https://happywangenerator.cc/api/
- Blog: https://happywangenerator.cc/blog/

## Tech

Static site + Cloudflare Pages Functions (auth, credits, checkout) with KV storage. This repository contains the site source; secrets are managed as Cloudflare environment variables and are not stored in the repo.
