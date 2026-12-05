# Sources that answer directly

These are public services made to be read by programs. They need no key,
they do not put up a wall, and `web_fetch` returns their JSON as it is. Use
one when the page a person would look at will not open, or when you want
the number and not the article around it.

Each one below answered a plain `web_fetch` on 2026-12-05. They are other
people's free services: ask once for the fact you need, never in a loop.
Fill in the parts in `<angle brackets>`.

## Sport

| What | Address |
|---|---|
| Today's games and scores, any big league | `https://site.api.espn.com/apis/site/v2/sports/<sport>/<league>/scoreboard` with `hockey/nhl`, `football/nfl`, `basketball/nba`, `baseball/mlb` |
| One team's schedule and results | `https://site.api.espn.com/apis/site/v2/sports/<sport>/<league>/teams/<abbreviation>/schedule` |
| NHL standings now | `https://api-web.nhle.com/v1/standings/now` |
| MLB standings | `https://statsapi.mlb.com/api/v1/standings?leagueId=103,104` |

A score from one of these is as of the moment you asked. Say "as of now"
for a game in progress.

## Money

| What | Address |
|---|---|
| A crypto price now | `https://api.coinbase.com/v2/prices/<COIN>-USD/spot` |
| Exchange rates (European Central Bank, daily) | `https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR,GBP` |
| US Treasury average interest rates | `https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?page[size]=5&sort=-record_date` |

## Places and travel

| What | Address |
|---|---|
| Find a place (name to coordinates) | `https://photon.komoot.io/api/?q=<place>&limit=1` |
| Driving distance and time | `https://router.project-osrm.org/route/v1/driving/<lon>,<lat>;<lon>,<lat>?overview=false` (longitude first; distance in metres, duration in seconds, no traffic) |
| Tide predictions (needs the NOAA station number) | `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?date=today&station=<station>&product=predictions&datum=MLLW&time_zone=lst_ldt&interval=hilo&units=english&format=json` |
| Earthquakes in the last day | `https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson` |
| Weather alerts for a state | `https://api.weather.gov/alerts/active?area=<two-letter state>` (the weather tools come first; this is the fallback) |

## Software

| What | Address |
|---|---|
| A project's latest release | `https://api.github.com/repos/<owner>/<repo>/releases/latest` (a few dozen requests an hour without a login) |
| An npm package | `https://registry.npmjs.org/<package>/latest` |
| A Python package | `https://pypi.org/pypi/<package>/json` |
| What programmers are saying | `https://hn.algolia.com/api/v1/search?query=<words>&tags=story` |

## Books, papers, food, government

| What | Address |
|---|---|
| A book (title, author, editions) | `https://openlibrary.org/search.json?q=<words>&limit=5` |
| A published paper | `https://api.crossref.org/works?query=<words>&rows=5` |
| A preprint | `http://export.arxiv.org/api/query?search_query=all:<words>&max_results=5` |
| A packaged food by barcode | `https://world.openfoodfacts.org/api/v2/product/<barcode>.json?fields=product_name,nutriments` |
| A US federal rule or notice | `https://www.federalregister.gov/api/v1/documents.json?per_page=5&conditions[term]=<words>` |

## News and search, read as pages

| What | Address |
|---|---|
| Recent articles on a topic, with dates | `https://news.google.com/rss/search?q=<words>&hl=en-US&gl=US&ceid=US:en` |
| A second search engine | `https://html.duckduckgo.com/html/?q=<words>` |
| A third | `https://www.bing.com/search?q=<words>` |

## Older copies

| What | Address |
|---|---|
| Is there a stored copy, and from when | `https://archive.org/wayback/available?url=<address>` |
| The copy nearest a day | `https://web.archive.org/web/<YYYYMMDD>/<address>` |

The archive slows down a caller that asks often. A `429` from it means wait,
not that the copy is missing.

## Tried and not listed

- Wikipedia's own API and Reddit's JSON turned a plain request away that
  day. Their ordinary pages open through `web_fetch` like any other page.
- OpenStreetMap's own place search turned the request away; the place
  search above is built on the same map.
