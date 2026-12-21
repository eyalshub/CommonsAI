---
name: linkedin-research
description: Researching LinkedIn people, companies and jobs. Use the linkedin_* tools first; web search is only a fallback.
---

# LinkedIn Research

## Start immediately
Your first tool call after loading this skill is a LinkedIn search. Do not call `create_tasks` or load other skills before it. Tool rounds are limited; spend them on searching.

## Tools, in order
| Need | Tool |
|---|---|
| People by name, role, company or place | `linkedin_search_profiles(query, count)` |
| One profile in detail | `linkedin_get_profile(url)` |
| Job postings | `linkedin_search_jobs(keywords, location, count)` |
| Fallback only, after the above returned nothing useful | `search_web(query)`, then `fetch_url` |

## Rules
- Always pass every required argument (`query`, `keywords`). Use exact tool names and complete arguments.
- Companies: use `linkedin_search_profiles` with the company name plus a role (for example "Silverfort security engineer").
- Batch independent searches in one round (up to 4 calls), so one round covers many items.
- If a result has a `note` saying the search engines are rate-limited, stop searching. Do not repeat the same or a similar query. Use `fetch_url` on a known URL, or answer from what you have and say what is missing.
- LinkedIn often blocks direct reads (HTTP 999/429), so a profile may hold only a name and a headline: then give the direct LinkedIn URL for the user to open.

## Output
Per result: name, headline/title, location (if known), LinkedIn URL, one-line summary, source.
