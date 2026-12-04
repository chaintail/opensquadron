# CoinGecko attribution rule

Sources and read times (UTC):

- Listing "Long Tail: AI Agents with Coingecko Data", https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data/ (text read from https://superteam.fun/api/listings/details/long-tail-ai-agents-with-coingecko-data), read 2026-12-04T12:24Z
- Hackathon page, https://superteam.fun/earn/hackathon/long-tail/ , read 2026-12-04T12:23Z. It holds no attribution sentence and links no track listing; the four track listings come from https://superteam.fun/api/hackathon/long-tail
- Attribution guide, https://brand.coingecko.com/resources/attribution-guide (read as https://brand.coingecko.com/resources/attribution-guide.md), 2026-12-04T12:25Z
- Brand Kit, https://brand.coingecko.com/resources/brand-kit (read as .md), 2026-12-04T12:25Z

## 1. Listing sentences (verbatim)

Submission requirements, under "What to submit":

> A link to your live app or demo. If there's no UI (an agent or bot), link the repo.
> A public GitHub repo.
> A demo video of up to 3 minutes (YouTube, Loom or X), viewable by anyone with the link.
> A README with setup steps and an .env.example (no real keys), a short "How Coingecko API is used" section, a "How Solana is used" section, two to four screenshots or GIFs, and, for an existing project, what was built from 1 Dec onwards.
> Coingecko API data attributed wherever it's shown, following the attribution guide.
> Anything else, such as docs or a deck, goes in the repo.

The "attribution guide" link in the listing points to https://brand.coingecko.com/resources/attribution-guide. The listing gives no attribution wording of its own. The only other lines that touch the topic:

> Coingecko API data must be a core part of the product. Other APIs, data and infrastructure are welcome.
> Never commit API keys. Leaked keys or fabricated results take an entry out of the running.
> Projects that mention Coingecko but don't use the API in a meaningful way.
> Use the Coingecko MCP server, the Agent Skill, the SDKs or plain REST.

Treasury idea, from "Ideas to get started" (AI Agents track):

> Treasury agent for Squads multisigs. Watches a DAO or startup treasury, flags when stablecoin runway or single-token exposure crosses a policy you set, and drafts a rebalance proposal in Squads. Data: token prices, pool liquidity to size trades.

> These are prompts, not requirements. Bring your own idea.

Track lens: "This track's lens: does it act reliably on its own, and are its answers grounded in data?"

Deadline: 2026-12-15T23:59:59Z. Complimentary key access form closes 12 Dec, 23:59 UTC.

## 2. Attribution guide (verbatim)

### Crypto Price & Market Data - via Coingecko

> When displaying crypto price and market data powered by Coingecko, please attribute it as follows:
>
> Text attribution
> 1. "Data provided by Coingecko" (link: https://www.coingecko.com)
> 2. "Price data by Coingecko" (link: https://www.coingecko.com)
> 3. "Source: Coingecko" (link: https://www.coingecko.com)
> 4. "Powered by Coingecko API" (link: https://www.coingecko.com/en/api/)
>
> Logo Attribution
> Include the Coingecko logo with a hyperlink to https://www.coingecko.com or https://www.coingecko.com/en/api.
>
> The attribution sample images below are just for reference. Do NOT download them to use directly on your website or application. Please download the actual SVG/PNG logos on our Brand Kit (https://brand.coingecko.com/resources/brand-kit), Remember to add the hyperlink to the logo in your code as mentioned above.
>
> Add the text "Data powered by" OR "Price data provided by" next to the logo manually. You may use your website's/brand's default font for this text. We recommend a simple sans serif like Inter, to keep things professional.

### On-chain Data - via GeckoTerminal

> When displaying on-chain data from GeckoTerminal or Coingecko API, please attribute it as follows:
>
> Text Attribution:
> 1. "On-chain data provided by GeckoTerminal" (link: https://www.geckoterminal.com)
> 2. "Powered by GeckoTerminal" (link: https://www.geckoterminal.com)
> 3. "Source: GeckoTerminal" (link: https://www.geckoterminal.com)
> 4. "Powered by Coingecko API" (link: https://www.coingecko.com/en/api/)
>
> Logo Attribution
> Include the GeckoTerminal logo with a hyperlink to https://www.geckoterminal.com or https://www.coingecko.com/en/api, depending on the data source.
>
> Add the text "On-chain data powered by" OR "On-chain data provided by" next to the logo manually.

### Do's

> Ensure that the attribution is placed in a visible location, close to where the data is displayed, i.e. above or below the data set.
> Use our official logo and follow our logo usage guidelines (https://brand.coingecko.com/visual-identity/logo).
> If you're unsure about how to attribute or plan to use our logos for marketing purposes, please reach out to us by filing a support request (https://support.coingecko.com/hc/en-us).
> Optionally, you may append the following UTM to the hyperlink: ?utm_source=[projectname]&utm_medium=referral

### Don'ts

> Do not modify or alter our logos. Always use them in accordance with guidelines.
> Do not remove or obscure the attribution.
> Do not attribute us to the wrong data source. If the data is from another provider, do not incorrectly attribute it to us.
> Avoid using our data in ways that could mislead users or suggest endorsement by us, unless explicitly authorized. More specifically, refrain from claims like: "We partner with Coingecko"; "Our app is in collaboration with Coingecko to provide..."; "Coingecko is our official data partner"; "Coingecko recommends our app"; "Together with Coingecko, we..."; "Endorsed by Coingecko"
> Avoid using our data without proper attribution. A link credit allows us to keep supplying you with useful data for free.
> While attribution is important, avoid overloading a single page or section with excessive attributions. Ensure they are minimal yet clear and concise.

### Logo files

Official SVG/PNG logo files are downloaded from the Brand Kit: https://brand.coingecko.com/resources/brand-kit (file downloads listed on that page). Logo usage guidelines: https://brand.coingecko.com/visual-identity/logo.

## 3. What the apps show

The listing states no wording; it requires attribution "following the attribution guide". The line taken is the guide's option 4, which covers both price/market data and on-chain data served through the API:

- Line: **Powered by Coingecko API**
- Link target: https://www.coingecko.com/en/api/ (optional suffix `?utm_source=opensquadron&utm_medium=referral`)
- Logo form: official Coingecko logo from the Brand Kit, hyperlinked to https://www.coingecko.com/en/api, with the text "Data powered by" beside it (price data: "Price data provided by").

| Surface | What to show | Logo source |
| --- | --- | --- |
| Data screen (prices, balances valued in USD, pool data) | Logo form, placed directly above or below the data set | Brand Kit SVG, linked as above |
| Policy screen (treasury policy thresholds, exposure, runway) | Text line "Powered by Coingecko API" under any figure that uses Coingecko prices | Brand Kit SVG optional; text line suffices |
| ChatGPT card | Text line "Powered by Coingecko API" as a link at the foot of the card, once per card | Brand Kit PNG if the card renders images; otherwise text only |

Rules that apply on every surface: one attribution per section, no wording that implies partnership or endorsement, no attribution on figures from another provider, logo unaltered. The repository README carries a "How Coingecko API is used" section and shows the same attribution line.
