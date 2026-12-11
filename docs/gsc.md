# Google Search Console

Search Console uses a source-specific Google OAuth grant with only
https://www.googleapis.com/auth/webmasters.readonly (plus identity scopes).
It shares the existing source ownership, PKCE callback, encrypted KV and D1
infrastructure; it does not change CWS or GA4 authorization.

## Setup

1. Enable **Google Search Console API** (searchconsole.googleapis.com) in the
   Google Cloud project containing the existing OAuth client; configure the
   read-only scope in the consent screen as necessary. The existing exact
   /source-oauth/callback redirect URI is reused.
2. Register a source with sourceType=gsc and externalResourceId equal to the
   exact Search Console property identifier, e.g. sc-domain:example.com or
   https://example.com/. Do not supply a Google user ID; ownership is verified.
3. Call begin_data_source_oauth for the returned sourceId and complete consent.
   Verify authorization with get_gsc_site; Google must grant access to the
   actual property, not just the OAuth scope.
4. Call query_gsc with a sourceId and date range of at most 31 days; it saves
   all returned report rows within the safety bounds. Use get_gsc_history
   with dimension=query/page/country/device, limit and offset to read history.
5. Opt in via set_gsc_daily_collection. At 9 AM Pacific the collector refreshes
   seven days ending three days before today. Missing dates remain absent.
6. get_gsc_sitemaps and inspect_gsc_url are live read-only checks; inspection
   only accepts URLs in the registered property. They are not stored.

## Semantics

- Only finalized Google web search results are collected; search reporting
  dates are America/Los_Angeles. Recent results may take 2–3 days or longer.
- Daily totals are queried independently at property aggregation. Query,
  country and device use property aggregation; page uses page aggregation.
- CTR is a fraction, and average position is not a rank snapshot. Do not sum
  CTR or position across rows; use appropriate weighted calculations.
- Anonymized queries and Google row limits can omit breakdown data. Do not
  treat absent rows as zero or force reconciliation with daily totals.
- Pagination is bounded to 4,000 rows per report; a larger report fails before
  persistence rather than silently truncating. Use a smaller date range.
- D1 replaces only dates returned by the independent daily report, and does
  so transactionally after all five upstream reports have succeeded.
- Sitemap status and URL inspection are not site-wide index coverage counts.
  URL Inspection describes Google's indexed version, not a live crawl.
- No index submission, sitemap writing, site verification or write scope.

## Deployment

Apply migrations/0011_gsc.sql atomically after a D1 Time Travel bookmark.
The migration copies the entire existing source FK family before removing
old tables; it preserves existing source IDs, grants, active OAuth state,
collection config and history. Do not disable foreign keys or drop the parent
while children still reference it. Run npm test and npm run check first.
Verify table counts and foreign_key_check, then deploy via existing production
workflow and confirm existing GA4 still reads. Complete new GSC OAuth and
verify the property before enabling collection.
