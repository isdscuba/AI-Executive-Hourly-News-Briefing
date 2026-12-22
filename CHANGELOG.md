# Changelog

All notable changes to this project will be documented here.

## Unreleased

- NYC / Long Island brief for 7:15 AM and 7:15 PM ET, with its own sources, rules and state; sports scores come from ESPN's scoreboard. On since 2026-12-21 (`LOCAL_BRIEF_ENABLED=true`). Trial without sending: `node src/localBrief.js --hours=30`.
- Telegram alerts for broken news feeds, for both briefs: when more than half of a brief's feeds still fail after retries, and when one feed has failed for more than 24 hours (and at least three runs). Each problem is reported once until it clears (`src/feedHealth.js`, state in `data/feed-health.json`).
- Tests for the Plainview filter and for fetching NY scores.

## [1.1.0] — 2026-04-22

### Changed
- Dedup window expanded from 1 to 3 briefs — Gemini now sees the last 3 hours of coverage to avoid re-reporting stories
- Tweet-level dedup added: tweet texts seen in any of the last 3 runs are filtered out before the Gemini call, eliminating API overlap and slow-moving story noise
- `state.json` schema updated: `lastBriefText` (single string) replaced by `recentBriefs[]` and `recentTweets[]` (rolling arrays, max 3 entries each, newest first)
- `saveState()` now accepts tweet batches as a second argument
- `generateBrief()` now accepts `recentBriefs` as a string array instead of a single nullable string
- Gemini dedup prompt now includes up to 3 prior briefs in tagged blocks (`PREVIOUS_BRIEF_1_DO_NOT_OUTPUT` … `PREVIOUS_BRIEF_3_DO_NOT_OUTPUT`)
- Auto-migrates old `state.json` (single `lastBriefText` field) to new schema on first run after upgrade
- Pipeline log updated to show tweet dedup counts and number of prior brief/tweet sets in use

## [Unreleased]

### Added
- Free news feeds (Bluesky, RSS, Telegram) are now the primary source, including Bloomberg, CNBC, SCMP, Kyiv Independent, Jerusalem Post and Mannie Fabian
- Every brief gets a delete-only AI review that removes reworded repeats and soft news

### Changed
- ZeroHedge is no longer a source: it mostly retold other outlets' stories, often days late. The rules that credit it and keep it out of Urgent stay in the code in case it returns
- Twitter is off unless `TWITTER_ENABLED=true`; when on, tweets are added to the news feeds and errors go to the log only
- Briefs are headed `INTEL BRIEF`
- Tweet source switched from twitterapi.io (permanently shut down 2026-12-19) to TwitterAPIs (twitterapis.com)

### Fixed
- Items the AI review marks as not urgent move from Urgent down to their normal section
- The AI review now checks for repeats across the last 5 days of sent briefs (was about 16 hours), so a vote or announcement is not sent again days later with extra detail. New attacks, next steps and higher counts still go out
- A line that joins two separate stories is split, and each half is checked for repeats on its own
- The outcome or a higher death toll of a story already sent is always reported, not treated as a repeat
- Events more than a day old give the day, and a day the source does not give is removed
- Similar events (two boat strikes) are kept apart instead of being merged into one
- A running story gets one line per brief unless there is a major development
- Morning brief no longer loses overnight stories: the prompt's 2-hour rule is gone and the per-source limit is 100 (was 40)
- Items are scored for importance first, so top stories are no longer skipped at random (3 Gemini calls at most)
- Claims by governments, militaries and state media are attributed, and unproven allegations stay out of Urgent
- News feeds that fail are retried twice, and each run looks back 8 hours past the last one for stories it has not seen
- Briefs keep the actor and any "reportedly" from the source, and never credit an outlet the source does not name
- The AI review also checks recent briefs, so a reworded story is not sent twice unless it has new facts
- An urgent story written twice keeps its urgent slot, using the fuller copy
- Stories resting on another outlet's report or unnamed officials name the outlet and keep the hedge
- Section headings that lose their emoji are restored instead of being treated as stories
- Layout is rebuilt in code: bullets, one heading per section
- A reply blocked by Gemini's content filter is retried instead of silently dropping the run's news
- Batches now follow pagination (up to 5 pages); previously anything past the first 20 tweets was silently dropped

### Added
- Initial GitHub repository setup
