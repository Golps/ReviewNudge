<p align="center"><img src="icons/icon-96.png" width="64" alt=""></p>
<h1 align="center">ReviewNudge</h1>

<p align="center">
  <b>Request reviews for eligible orders in Amazon Seller Central with one click.</b><br>
  Runs locally in your browser. Order results stay on your device.<br>
  Only Seller Central receives the checks and review requests. No ReviewNudge server or analytics.
</p>

<p align="center">
  <img alt="Chrome" src="https://img.shields.io/badge/Chrome-121%2B-4285F4?logo=googlechrome&logoColor=white">
  <img alt="Firefox" src="https://img.shields.io/badge/Firefox-142%2B-FF7139?logo=firefoxbrowser&logoColor=white">
  <img alt="Safari" src="https://img.shields.io/badge/Safari-17%2B-006CFF?logo=safari&logoColor=white">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-232F3E">
  <img alt="No tracking" src="https://img.shields.io/badge/data%20collected-none-2E7D32">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-FF9900">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#see-it-in-action">Video</a> ·
  <a href="#privacy-and-safety">Privacy</a> ·
  <a href="#how-reviewnudge-is-different">How it's different</a> ·
  <a href="docs/HOW-IT-WORKS.md">Under the hood</a> ·
  <a href="#faq">FAQ</a>
</p>

---

## See it in action

[Watch in full quality: the 33-second captioned demo (MP4)](https://github.com/Golps/ReviewNudge/raw/refs/heads/main/docs/media/ReviewNudge-overview-full.mp4)

<img src="docs/media/ReviewNudge-overview.webp" alt="ReviewNudge labels each order on the Manage Orders page, shows when an order opens for requests, sends requests one at a time across two pages, and ends with a green summary: 9 review requests sent, 3 returns or refunds skipped, and the dates of the next batch." width="100%">

<sub>Recorded with the real extension on a local test page that imitates Seller Central. The store, orders, buyer names and Amazon responses are made up. Waiting time is sped up where marked. No buyers were contacted.</sub>

## Why ReviewNudge exists

ReviewNudge was built by an Amazon seller who wanted to use **Amazon's own Request a Review button**, the one already in every order, without clicking it hundreds of times a week, and without handing store access to a third-party review service.

Most review tools ask you to connect your seller account to their servers, pay a monthly fee, or trust a script that fires requests as fast as it can. ReviewNudge does the opposite: it adds one button to the orders page you already use, and it works through your orders the way a careful person would, just without the clicking.

## What it does

| | |
|---|---|
| **One button** | Adds **Request Reviews** to Amazon's own toolbar on Manage Orders. One click handles every eligible order. |
| **Amazon's own request** | Sends exactly what Amazon's *Request a Review → Yes* sends. No custom messages, no emails, no templates. |
| **Asks Amazon first** | Before anything is sent, each order is checked with Amazon (read-only), so labels show what Amazon says: ready, already requested, or not open yet. Nothing is sent on a guess. |
| **The 5–30 day window** | Amazon only allows requests 5 to 30 days after delivery. Each order shows when its window opens, and orders are picked up once Amazon opens them. |
| **Skips returns and refunds** | Checks **Manage Returns** (seller-fulfilled and FBA) and the orders page first. Orders with a return (requested, pending, approved or completed) or a refund are skipped. |
| **Every page** | Works through the newest orders automatically, up to 100 pages. It stops when it reaches orders placed more than 45 days ago whose window has closed. |
| **Tells you what's next** | Finishes with a short summary and the next day more orders open, e.g. *Next batch: Sep 29 (4 orders)*. |
| **Private** | Processing and storage stay in your browser. The extension connects only to Seller Central through your existing session. |

## How it works

**1. Check the labels.** ReviewNudge checks eligibility with Amazon and marks returns and refunds it finds. Select an **Opens** label to see the estimated date. **Check & request review** checks again and sends a request if the order qualifies.

<img src="docs/images/order-details.png" alt="The compact Not eligible yet pop-up opens above the last order and shows an estimated date and a Check &amp; request review button." width="100%">

**2. Click Request Reviews.** ReviewNudge checks any orders it hasn't confirmed today, then sends one request at a time with a short pause between orders. Select **Stop** in the toolbar to end the run early.

<img src="docs/images/sending.png" alt="The toolbar shows the current request and a Stop control. The order list shows sent, returned, refunded and already requested labels." width="100%">

**3. Check the result.** The green summary shows the number sent, skipped orders and the next estimated opening date when available.

<img src="docs/images/run-summary.png" alt="Four review requests sent, two returns or refunds skipped, and one order expected to open on December 13." width="100%">

**If the returns check is incomplete**, an amber notice identifies the list ReviewNudge couldn't fully read. It still skips known returns and refunds, but other returns may have received a request.

<img src="docs/images/returns-warning.png" alt="An amber notice reports four requests sent and explains that the FBA returns check was incomplete." width="100%">

### What the labels mean

| Label | Meaning |
|---|---|
| **Request review** | Ready: Amazon accepts a request now. Tap it to send just that order. |
| **Opens ~Oct 4** / **Not eligible yet** | Amazon's window isn't open yet. The date is estimated from the order's delivery date + 5 days; Amazon is asked again each day. |
| **Sent ✓** | Amazon accepted the request. |
| **Already requested** | Amazon says a request already exists: sent by you, earlier, or outside ReviewNudge. |
| **↩ Returned · skipped** / **↩ Refunded · skipped** | Never sent. |
| **⊘ Past 30 days** | Amazon's window has closed for this order. |
| **Needs a look** | Yes was pressed but Amazon's answer wasn't seen. ReviewNudge asks Amazon again and updates it; it's never re-sent on its own. |
| **Error – tap** | A request really failed today. Tap for the reason and to try again. |

Select **Request review** to send a single request. Other labels open details. Press **Escape** to close the order pop-up. Hover over **Request Reviews** to see the last run's summary.

## Privacy and safety

ReviewNudge processes your orders locally. The extension needs a connection to Seller Central to check orders and request reviews.

- **Runs entirely in your browser.** There is no ReviewNudge server, account, or sign-up.
- **Talks only to Amazon Seller Central** (`sellercentral.amazon.com`), using the session you're already signed in with. It never sees or stores your password.
- **Stores very little, only on your computer:** each order's result (for example "sent" on a date), so labels survive a page reload. Each record is deleted automatically a day after that order's review window closes.
- **Collects nothing.** No analytics, no tracking, no third parties. Firefox's store listing declares "no data collected".
- **Two permissions only:** access to `sellercentral.amazon.com`, and local storage.
- **Open source.** Every line is in [`background.js`](background.js) and [`content/`](content/), about 2,900 lines of plain JavaScript with no libraries.

Full details: [docs/PRIVACY.md](docs/PRIVACY.md).

### See exactly what it reads: the diagnostic

Hold **Option** (Alt on Windows) and click **Request Reviews**. Instead of a run, a panel opens and lists every order on the page with:

- the label ReviewNudge shows, and what it has saved for that order,
- Amazon's own answer about whether a review can be requested (*can be requested*, *already requested*, or *not now*),
- where a return or refund was found for it (Manage Returns, Manage FBA returns, or the orders list),
- a ⚠ wherever something disagrees, and a total at the end.

It starts by reading Manage Returns and Manage FBA returns fresh and says whether each list could be read, how it was read, and how many returns it holds.

It sends **no review request** and changes nothing in Seller Central. (To read the returns lists it uses their page-size, filter and Next controls in an invisible copy of the page, as a run does, and Amazon's fresh answers also refresh ReviewNudge's own labels.) The text stays in your browser until you close the panel, which also stops it. Use its **Copy** button only if you want to share it, for example in a bug report. Order numbers do appear in it.

## How ReviewNudge is different

| | **ReviewNudge** | Hosted review services | Speed scripts |
|---|---|---|---|
| Where it runs | Your browser | Their servers, with access to your seller account | Your browser |
| What it sends | Amazon's own *Request a Review* | Amazon's request or their own emails | Amazon's request |
| Pace | One order at a time, with a 3–6 second pause | Varies | As fast as possible |
| Skips returns and refunds | Yes | Sometimes, often a paid option | Usually not |
| Follows the 5–30 day window | Yes: asks Amazon about each order first, and shows the date each one opens | Yes | Often relies on Amazon rejecting |
| Cost | Free | Monthly subscription | Free |
| Your data | Stays on your computer | Stored by the service | Stays local |

**Paced like a person.** ReviewNudge sends one request at a time with a short, varied pause between orders, the same requests you'd make clicking the button yourself. Before sending, it asks Amazon about each order with the same small, read-only check Amazon's own Request a Review page makes, a fraction of a second apart. It stops on its own if Amazon shows a CAPTCHA or sign-in page, or after two errors in a row. No tool can promise how Amazon treats automation, but ReviewNudge is built to stay well inside normal use: it never floods Amazon with requests, and it never uses Amazon's seller API or any hidden data feed.

**Asks only where a request makes sense.** A buyer in the middle of a return or refund has no reason to get a "please review" message, so ReviewNudge skips them. Everyone else in Amazon's window gets Amazon's standard, neutral request. ReviewNudge can't and doesn't ask for positive reviews.

## Install

**Get the files:** download the latest `ReviewNudge-x.y.z.zip` from [Releases](https://github.com/Golps/ReviewNudge/releases) and unzip it, or download or clone this repository. The folder you get **is** the extension: it has `manifest.json` at the top, and the same folder works in all three browsers.

<details open>
<summary><b>Chrome</b> (also Edge, Brave, Arc and other Chromium browsers)</summary>

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the **ReviewNudge** folder (the one with `manifest.json` inside).
3. Pin ReviewNudge from the puzzle-piece menu if you like, then open Seller Central → **Orders → Manage Orders**.

It stays installed. To update, replace the folder and click the reload arrow on its card.
</details>

<details>
<summary><b>Firefox</b> (142 or newer)</summary>

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and choose **manifest.json** inside the **ReviewNudge** folder.
3. If the button doesn't appear on Seller Central: Extensions menu (puzzle piece) → ReviewNudge → **Always allow on sellercentral.amazon.com**.

Temporary add-ons are removed when Firefox quits. For a permanent install, use a signed build from Releases once one is available.
</details>

<details>
<summary><b>Safari</b> (17 or newer, macOS)</summary>

Quick try (no Xcode):

1. Safari → Settings → Advanced → turn on **Show features for web developers**.
2. Safari → Settings → **Developer** → turn on **Allow unsigned extensions**.
3. Developer menu → **Add Temporary Extension…** → choose the **ReviewNudge** folder (the one with `manifest.json` inside).
4. On Seller Central, click the ReviewNudge icon → **Always Allow on This Website**.

Temporary Safari extensions are removed when Safari quits or after 24 hours.

Permanent install (free Apple ID is enough for your own Mac):

1. Install Xcode, then run `xcrun safari-web-extension-converter . --app-name ReviewNudge` inside the ReviewNudge folder.
2. Open the generated project in Xcode, choose your Personal Team under *Signing*, and click Run.
3. Turn on ReviewNudge in Safari → Settings → Extensions.
</details>

### Supported marketplaces

| Where | Status |
|---|---|
| Seller Central North America (`sellercentral.amazon.com`: US, Canada, Mexico, Brazil) | ✅ Supported |
| Seller Central in English | ✅ Required for now (Settings → Language in Seller Central) |
| Europe, UK, Japan, India, Australia and other Seller Central sites | Not yet. [Request your marketplace](https://github.com/Golps/ReviewNudge/issues/new/choose) |

## Under the hood

ReviewNudge is a single **Manifest V3** web extension: one code base that Chrome, Firefox and Safari all load unchanged.

```mermaid
flowchart LR
  subgraph Browser["Your browser"]
    UI["orders-page.js<br>button, labels, summary"]
    PG["amazon-pages.js<br>reads Amazon's pages"]
    BG["background.js<br>order results, one job at a time"]
    ST[("Local storage")]
  end
  SC["Amazon Seller Central"]
  UI <--> PG
  UI <--> BG
  BG <--> ST
  UI -- "same requests as your clicks<br>+ read-only lookups" --> SC
  PG -- "Manage Returns · order pages" --> SC
```

- **`background.js`** keeps one job at a time and records each order's result. Every piece of state is saved to storage, so the browser can pause it at any time without losing anything.
- **`content/orders-page.js`** adds the button and labels, asks Amazon about each order, reads the returns lists, sends the requests and moves through pages.
- **`content/amazon-pages.js`** reads Amazon's own pages (Manage Returns, Manage FBA returns, and the Request a Review page when a fallback is needed).
- **One manifest for three browsers:** `background` lists both `service_worker` (Chrome, Safari) and `scripts` (Firefox); Firefox-only settings live under `browser_specific_settings`, and each browser ignores what it doesn't use.

The full technical walkthrough, including how dates are estimated, how returns are matched, and every fallback, is in **[docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**.

## FAQ

<details>
<summary><b>Is this allowed by Amazon?</b></summary>

ReviewNudge sends only Amazon's own *Request a Review* message, within Amazon's 5–30 day window, one order at a time, the same thing you can do by clicking the button in each order. It doesn't write messages, offer incentives, or ask for positive reviews. You're responsible for how you use it on your account; see the disclaimer below.
</details>

<details>
<summary><b>Why does it pause between orders?</b></summary>

On purpose. A short, varied pause keeps it at a human pace. Around 1,000 orders take roughly 1.5 hours. You can keep working in other tabs.
</details>

<details>
<summary><b>What if Manage Returns can't be read?</b></summary>

Skipping returns is best effort. If Manage Returns or Manage FBA returns can't be read in full, ReviewNudge still skips every return it could read and every order the orders page marks as returned or refunded, sends to the rest, and warns you in the batch summary or single-order success notice. A CAPTCHA or sign-in page stops it instead.
</details>

<details>
<summary><b>Does it check FBA returns?</b></summary>

Yes. After the seller-fulfilled list, ReviewNudge opens **Manage FBA returns** (one click away in Manage Returns) and skips every order on it. If the page lets it filter by **return authorized date**, it uses that, so a return counts from the day it's authorized. Otherwise it uses the widest date range on offer (up to the last year). Amazon's default FBA filter is by refund date, so in that case a return that's authorized but not yet refunded may not show. The orders page's "Refunded" label is checked for every order too.
</details>

<details>
<summary><b>Can I send to just one order?</b></summary>

Yes. Tap **Request review** under that order. Amazon is asked first, as in a full run.
</details>

<details>
<summary><b>Why do some labels change a few seconds after the page loads?</b></summary>

When Manage Orders opens, ReviewNudge reads your returns lists and asks Amazon about each order it hasn't confirmed today, then updates the labels with Amazon's answers. After the first visit of the day, labels come straight from what Amazon said earlier that day.
</details>

## Development

```sh
npm install          # test tools only; the extension has no dependencies
npm test             # runs the extension against a simulated Seller Central
npm run lint         # Mozilla's add-on checker
npm run package      # builds dist/ReviewNudge-<version>.zip for Releases and the stores
npm run icons        # rebuilds icons from assets/logo-1024.png
```

```
ReviewNudge/            ← this folder is the extension (load it in any browser)
├── manifest.json
├── background.js
├── content/            orders-page.js · orders-page.css · amazon-pages.js
├── icons/
├── tests/              simulated Seller Central (fake browser, fake Amazon pages)
├── scripts/            package.sh · make-icons.py
├── docs/               HOW-IT-WORKS.md · PRIVACY.md · images/ (screenshots) · media/ (overview video, MP4 and looping WebP)
└── assets/             full-size logo
```

Issues and pull requests are welcome. Please never include real order numbers, buyer names or screenshots with customer data.

## License and disclaimer

[MIT](LICENSE). ReviewNudge is an independent project. It is not affiliated with, endorsed by, or sponsored by Amazon. Amazon and Seller Central are trademarks of Amazon.com, Inc. or its affiliates. Use it at your own discretion and in line with Amazon's policies for your account.
