// Seller Central orders list.
// - "Request Reviews" in Amazon's toolbar: one click asks Amazon about every order
//   on the page, sends Amazon's review request to the ones Amazon says can be
//   requested, goes on page after page (Amazon's Next), then shows a summary with
//   the next days orders open. Click again to stop.
// - A label under each order number, from Amazon's own answer (looked up once a
//   day, read-only). Tap "Request review" to send just that order.
// - Orders on Manage Returns / Manage FBA returns, or with a return or refund in
//   their row, are never sent. If a returns list can't be read, the summary says so.
// No settings: the fastest working way to send is picked, with fallbacks.
// This script only reads order results; the background script writes them.
(() => {
  if (window.top !== window) return;
  const api = globalThis.browser ?? globalThis.chrome;

  const GAP_MIN_MS = 3000; // pause between orders when sending the whole page
  const GAP_MAX_MS = 6000;
  const RESULT_TIMEOUT_MS = 60000; // give up on one order after this
  const POST_TIMEOUT_MS = 20000; // the quick send's own time limit
  const RESCAN_MS = 3000;
  const FRAME_LOAD_TIMEOUT_MS = 25000; // an Amazon page loading in the invisible frame
  const OPENS_AFTER_DELIVERY_DAYS = 5; // Amazon: requests 5–30 days after delivery
  const TYPICAL_TRANSIT_DAYS = 3; // used only when an order has no "Deliver by" date
  const TOO_OLD_DAYS = 45; // well past 30 days after any normal delivery
  const MAX_PAGES = 100; // 100 orders per page → up to 10,000 orders in one run
  const NEXT_PAGE_TIMEOUT_MS = 30000;
  const PAGE_SETTLE_MS = 1500; // new page must stop changing this long before it's used
  const POLL_PAGE_MS = 300;
  const RETURNS_REFRESH_MS = 15 * 60 * 1000; // re-read Manage Returns this often during a long run
  const RETURNS_READ_TIMEOUT_MS = 90000;
  // Manage Returns (seller-fulfilled), every status, last 90 days: new layout first, classic as backup.
  const RETURN_MARKETPLACES = 'ATVPDKIKX0DER%2CA2EUQ1WTGCTBG2%2CA1AM78C64UM0Y8%2CA2Q3Y263D00KWC'; // US, CA, MX, BR
  const RETURNS_URLS = [
    `/manage/returns/mfn?~return_status=Approved%2CPendingLabel%2CPendingRefund%2CPendingApproval%2CCompleted&~return_request_date%3Adr=preset%2C90%2C90%2Cday&~marketplace_id=${RETURN_MARKETPLACES}`,
    `/gp/returns/list/v2?searchBy=undefined&searchString=null&marketplaceIds=${RETURN_MARKETPLACES}&tabId=undefined&returnRequestState=undefined&orderBy=CreatedDateDesc&selectedDateRange=90&pendingActionsFilterBy=null&isOnPendingActionsTab=false`,
  ];
  const MARKETPLACES = [
    [/amazon\.com\.mx/i, 'A1AM78C64UM0Y8'],
    [/amazon\.com\.br/i, 'A2Q3Y263D00KWC'],
    [/amazon\.ca/i, 'A2EUQ1WTGCTBG2'],
    [/amazon\.com/i, 'ATVPDKIKX0DER'],
  ];

  const ORDER_ID = /\b\d{3}-\d{7}-\d{7}\b/;
  const ORDER_ID_G = /\b\d{3}-\d{7}-\d{7}\b/g;
  const EXACT_ID = /^\s*(?:order\s*(?:id|number|#)?\s*[:#]?\s*)?#?\s*(\d{3}-\d{7}-\d{7})\s*$/i;
  const REQUEST_LABEL = /^request (?:a )?review$/i;
  const LEAF_TAGS = new Set(['SPAN', 'DIV', 'TD', 'P', 'STRONG', 'B', 'LABEL', 'KAT-LABEL', 'H1', 'H2', 'H3', 'H4', 'LI']);
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const OUR_UI = '#nudge-pop, #nudge-toast, [data-nudge-ui], [data-nudge-id]';
  const INTERACTIVE = 'button, a, select, option, [role="button"], [role="link"], [role="menu"], [role="menuitem"], kat-button, kat-link, kat-dropdown';
  const FINAL_STATUSES = ['sent', 'already', 'skippedReturn', 'closed', 'unknown'];

  const sleep = globalThis.__nudgeSleep;
  const rand = (a, b) => a + Math.random() * (b - a);
  const pad = (n) => String(n).padStart(2, '0');
  const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const daysBetween = (a, b) => Math.round((new Date(`${b}T12:00:00`) - new Date(`${a}T12:00:00`)) / 86400000);
  const addDays = (day, n) => {
    const d = new Date(`${day}T12:00:00`);
    d.setDate(d.getDate() + n);
    return localDay(d);
  };
  const NBSP = '\u00a0'; // keeps "Sep 29 (4 orders)" together on one line
  const shortDate = (day) => new Date(`${day}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).replace(/\s/g, NBSP);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // Internal only: how orders are sent. 'fast' = the same request Amazon's Yes
  // button sends; 'page' = through Amazon's Request a Review page. Switches by itself.
  let settings = { method: 'fast', frameBlocked: false, v: 5 };
  let busy = false; // sending, or the diagnostic is running: one thing at a time
  let inBatch = false; // a Request Reviews run is going (the button stops it)
  let stopRequested = false;
  let progress = null; // { i, n, page, check? } while a run goes through a page
  let checkingReturns = false;
  let returnsUnread = ''; // which returns list couldn't be read during the current run
  let returnsList = null; // { at, ids: Set, failed?, fbaFailed? } from Manage Returns + Manage FBA returns
  let attention = false; // something failed; red dot on the toolbar button
  const buttons = new Map(); // orderId -> pill
  const anchors = new Map(); // orderId -> the order number element
  const working = new Set();
  let lastStatuses = {};
  let launcher = null; // toolbar button
  let pop = null; // per-order popup (#nudge-pop)
  let popId = null;
  const frameLoader = realFrameLoader;

  const get = async (keys) => (await api.storage.local.get(keys)) || {};
  // After the extension is reloaded or updated, this old copy of the script can't
  // reach it anymore: every call fails, so say so instead of hanging.
  const alive = () => {
    try {
      return !!(api.runtime && api.runtime.id);
    } catch (e) {
      return false;
    }
  };
  const send = (msg) => {
    try {
      return Promise.resolve(api.runtime.sendMessage(msg)).catch(() => null);
    } catch (e) {
      return Promise.resolve(null);
    }
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  // ---------- when an order should open up ----------
  // Amazon's clock starts at DELIVERY (requests open 5 days after it), not at the
  // order date. We estimate delivery from the row:
  //   - "Deliver by" date (the latest promised delivery), else order date + a few days
  //   - "Delivered" shown in the row → delivery was today at the latest
  //   - "In transit" / "Out for delivery" → not delivered yet, so tomorrow at the earliest
  function opensOn(b) {
    const today = localDay();
    let delivery = b.dataset.nudgeDeliverBy || (b.dataset.nudgeDate ? addDays(b.dataset.nudgeDate, TYPICAL_TRANSIT_DAYS) : '');
    if (!delivery) return '';
    if (b.dataset.nudgeDelivery === 'delivered' && delivery > today) delivery = today;
    if (b.dataset.nudgeDelivery === 'inTransit' && delivery <= today) delivery = addDays(today, 1);
    return addDays(delivery, OPENS_AFTER_DELIVERY_DAYS);
  }
  // Last day Amazon allows a request: 30 days after the (latest possible) delivery.
  function closesOn(b) {
    const opens = opensOn(b);
    return opens ? addDays(opens, 30 - OPENS_AFTER_DELIVERY_DAYS) : '';
  }
  const olderThanLimit = (b, today) => !!b.dataset.nudgeDate && daysBetween(b.dataset.nudgeDate, today) > TOO_OLD_DAYS;
  // Past the window by the dates alone (no need to ask Amazon).
  function pastByDates(b, today) {
    const closes = closesOn(b);
    if (closes && today > closes) return true;
    if (!olderThanLimit(b, today)) return false;
    // An old order is still open while its promised delivery date allows it
    // (long handling times, slow shipping).
    const deliverBy = b.dataset.nudgeDeliverBy;
    return !(deliverBy && today <= addDays(deliverBy, 30));
  }

  // ---------- what each pill says ----------
  const V = (label, kind, group, opts = {}) => ({ label, kind, group, final: !!opts.final, batch: !!opts.batch, act: !!opts.act, title: opts.title || '' });

  // The labels an order can show, and nothing else:
  //   Request review      – Amazon accepts a request now: tap to send
  //   Opens ~date / Not eligible yet – Amazon's window isn't open
  //   Sent ✓ / Already requested     – a request exists
  //   ↩ Returned · skipped / ⊘ Past 30 days / Needs a look
  //   Error – tap         – a send that really failed today
  function viewOf(rec, b, today) {
    const orderDate = b ? b.dataset.nudgeDate : '';
    const opens = b ? opensOn(b) : '';
    const notOpenYet = !!opens && opens > today;
    const age0 = orderDate ? daysBetween(orderDate, today) : null;
    const past = () => V('⊘ Past 30 days', 'past', 'past 30 days', { final: true });
    const isPast = !!b && pastByDates(b, today);
    const waiting = () =>
      notOpenYet ? V(`Opens ~${shortDate(opens)}`, 'muted', 'not eligible yet') : V('Not eligible yet', 'muted', 'not eligible yet');
    // Ready to send: the estimated open date has passed (or there's nothing to estimate from).
    const ready = () =>
      notOpenYet ? waiting() : V('Request review', 'action', 'to send', { batch: true, act: true });
    if (rec && rec.status) {
      switch (rec.status) {
        case 'sent':
          return V('Sent ✓', 'ok', 'sent', { final: true });
        case 'already':
          return V('Already requested', 'muted', 'already requested', { final: true });
        case 'eligible':
          // Amazon itself said today that it accepts a request.
          if (rec.verifiedDay === today) return V('Request review', 'action', 'to send', { batch: true, act: true });
          break;
        case 'skippedReturn':
          return V(rec.returnKind === 'refund' ? '↩ Refunded · skipped' : '↩ Returned · skipped', 'returned', 'returns/refunds skipped', { final: true });
        case 'closed':
          return past();
        case 'unknown':
          return V('Needs a look', 'warn', 'need a look', { final: true });
        case 'notEligible':
          if (isPast) return past();
          // Over 30 days old and Amazon says no: almost certainly closed. Not final:
          // it's still asked about once a day until the dates say it's past.
          if (!notOpenYet && age0 !== null && age0 > 30 && rec.checkedDay === today) return V('⊘ Past 30 days', 'past', 'past 30 days');
          if (rec.checkedDay === today) return waiting();
          break;
        case 'error':
          if (rec.checkedDay === today) return V('Error – tap', 'err', 'errors', { batch: true });
          break;
        default:
          break;
      }
      // Tried on an earlier day, or verified as sendable: ready once it should be open.
      if (isPast) return past();
      return ready();
    }
    const age = orderDate ? daysBetween(orderDate, today) : null;
    if (age !== null && age < OPENS_AFTER_DELIVERY_DAYS) return waiting();
    if (isPast) return past();
    return ready();
  }

  // Short explanation for the popup: title, one line, maybe a button.
  function explain(rec, b, today) {
    const s = rec && rec.status;
    const isToday = rec && rec.checkedDay === today;
    const opens = opensOn(b);
    const age = b.dataset.nudgeDate ? daysBetween(b.dataset.nudgeDate, today) : null;
    const openLine = opens && opens > today ? `Estimated opening date: ${shortDate(opens)}. ` : '';
    if (s === 'sent') return { tone: 'ok', title: '✓ Review requested', line: 'Amazon accepted the request.' };
    if (s === 'already') return { tone: 'muted', title: 'Already requested', line: 'Amazon already sent one for this order.' };
    if (s === 'skippedReturn') {
      return { tone: 'returned', title: rec.returnKind === 'refund' ? 'Refunded – skipped' : 'Returned – skipped', line: rec.detail };
    }
    const closes = closesOn(b);
    if (s === 'unknown') return { tone: 'warn', title: 'Needs a look', line: "Yes was pressed, but Amazon's answer wasn't seen. ReviewNudge asks Amazon again tomorrow, or check this order in Seller Central." };
    const pastNow = s === 'closed' || pastByDates(b, today) || (s === 'notEligible' && isToday && !(opens && opens > today) && age !== null && age > 30);
    if (pastNow) return { tone: 'muted', title: 'Past the 30-day window', line: `Amazon only allows requests up to 30 days after delivery${closes ? ` (last day ~${shortDate(closes)})` : ''}.` };
    if (s === 'notEligible' && isToday) {
      return { tone: 'muted', title: 'Not eligible yet', line: `${openLine}Amazon said no today. We’ll check again tomorrow.`, action: 'Check & request review' };
    }
    if (s === 'error' && isToday) return { tone: 'err', title: "Didn't go through", line: rec.detail, action: 'Request review' };
    if (opens && opens > today) {
      return { tone: 'muted', title: 'Not eligible yet', line: `${openLine}Amazon checks eligibility before sending.`, action: 'Check & request review' };
    }
    if (age !== null && age < OPENS_AFTER_DELIVERY_DAYS) {
      return { tone: 'muted', title: 'Not eligible yet', line: 'Ordered less than 5 days ago. Amazon checks eligibility before sending.', action: 'Check & request review' };
    }
    const confirmed = s === 'eligible' && rec.verifiedDay === today;
    return {
      tone: 'info',
      title: 'Ready to request',
      line: confirmed ? 'Amazon says it accepts a review request for this order.' : 'Should be open now. Amazon is asked first, and nothing is sent unless it says yes.',
      action: 'Request review',
    };
  }

  // ---------- pills ----------
  const COLORS = {
    action: ['#fff4e5', '#8a4b00', '#f0b35c'],
    ok: ['#e6f4ea', '#1e6b34', '#9fd3ae'],
    muted: ['#f1f1f1', '#5f5f5f', '#d5d9d9'],
    warn: ['#fff3cd', '#7a5a00', '#e8cf7a'],
    err: ['#fdecea', '#a1261b', '#f1aaa3'],
    returned: ['#ffffff', '#b12704', '#b12704'],
    past: ['#e3e6e6', '#565959', '#bbbfbf'],
    busy: ['#eef2f7', '#333344', '#cfd6e0'],
  };

  // Inline styles, so pills look right even inside Amazon's shadow DOM.
  function paint(btn, view) {
    const [bg, fg, border] = COLORS[view.kind] || COLORS.muted;
    btn.textContent = view.label;
    btn.title = view.title || (view.act ? 'Send the review request for this order' : 'Tap for details');
    Object.assign(btn.style, {
      margin: '0',
      padding: '0 10px',
      height: '22px',
      font: 'inherit',
      fontSize: '12px',
      fontWeight: '600',
      lineHeight: '20px',
      borderRadius: '100px',
      border: `1px ${view.kind === 'returned' ? 'dashed' : 'solid'} ${border}`,
      background: bg,
      color: fg,
      cursor: view.kind === 'busy' ? 'progress' : 'pointer',
      whiteSpace: 'nowrap',
      verticalAlign: 'middle',
      display: 'inline-block',
      boxShadow: btn.dataset.nudgeId === popId && pop && !pop.hidden ? '0 0 0 2px #007185' : 'none',
    });
  }

  function paintOne(btn) {
    const id = btn.dataset.nudgeId;
    if (working.has(id)) paint(btn, V('Sending…', 'busy', ''));
    else paint(btn, viewOf(lastStatuses[id], btn, localDay()));
  }

  async function repaintAll() {
    const { statuses = {} } = await get(['statuses']);
    lastStatuses = statuses;
    for (const btn of buttons.values()) if (btn.isConnected) paintOne(btn);
    renderLauncher();
    if (popId && pop && !pop.hidden) renderPop();
  }

  // ---------- finding orders and Amazon's toolbar (old and new layouts) ----------
  function* allElements() {
    const stack = [document];
    while (stack.length) {
      const root = stack.pop();
      for (const e of root.querySelectorAll('*')) {
        yield e;
        if (e.shadowRoot) stack.push(e.shadowRoot);
      }
    }
  }

  const labelOf = (e) => (e.getAttribute('label') || e.getAttribute('aria-label') || e.textContent || '').replace(/\s+/g, ' ').trim();
  const fallbackUrl = (id) => `${location.origin}/orders-v3/order/${id}`;
  const isClickable = (e) => e.tagName === 'BUTTON' || e.tagName === 'KAT-BUTTON' || e.tagName === 'A' || e.getAttribute('role') === 'button';

  function scanPage() {
    const byText = [];
    const byHref = [];
    const byLeaf = [];
    const toolbar = {};
    let hasAmazonRequestButton = false;
    for (const e of allElements()) {
      if (e.closest(OUR_UI)) continue;
      const tag = e.tagName;
      if (tag === 'A' && e.hasAttribute('href')) {
        const href = e.getAttribute('href') || '';
        const text = (e.textContent || '').match(EXACT_ID);
        const inHref = href.match(ORDER_ID);
        if (text) byText.push([text[1], inHref && inHref[0] === text[1] ? new URL(href, location.href).href : fallbackUrl(text[1]), e]);
        else if (inHref && /order/i.test(href)) byHref.push([inHref[0], new URL(href, location.href).href, e]);
      } else if (LEAF_TAGS.has(tag) && e.childElementCount === 0 && !e.closest('a, button')) {
        const m = (e.textContent || '').match(EXACT_ID);
        if (m) byLeaf.push([m[1], fallbackUrl(m[1]), e]);
      }
      if (isClickable(e)) {
        const label = labelOf(e);
        if (REQUEST_LABEL.test(label)) hasAmazonRequestButton = true;
        if (/^refresh$/i.test(label) && !toolbar.refresh) toolbar.refresh = e;
        else if (/^set table preferences$/i.test(label) && !toolbar.prefs) toolbar.prefs = e;
      }
    }
    const rows = new Map();
    for (const [id, url, anchor] of [...byText, ...byHref, ...byLeaf]) {
      if (!rows.has(id)) rows.set(id, { id, url, anchor });
    }
    return { rows: [...rows.values()], hasAmazonRequestButton, toolbar };
  }

  // The Canceled tab/filter of Manage Orders is selected: ReviewNudge stays out of it.
  function onCanceledTab() {
    if (/cancell?ed/i.test(location.search + location.hash)) return true;
    for (const e of document.querySelectorAll('[role="tab"], kat-tab, kat-tab-item, kat-tab-pill')) {
      const on = e.getAttribute('aria-selected') === 'true' || e.hasAttribute('selected') || e.getAttribute('aria-current') === 'true' || e.getAttribute('active') === 'true' || /\b(?:selected|active)\b/i.test(e.getAttribute('class') || '');
      if (on && /^cancell?ed\b/.test(labelOf(e).toLowerCase())) return true;
    }
    return false;
  }

  function isListPage() {
    const p = (location.pathname + location.hash).toLowerCase();
    if (!p.includes('order')) return false;
    if (/\/order\/\d{3}-\d{7}-\d{7}/.test(p)) return false; // a single order's page
    return !/messaging|review|return|solicit/.test(p);
  }

  // Text with a space between elements ("Sep 25, 2026" + "Deliver by" must not become "2026Deliver").
  function spacedText(node, skipInteractive) {
    const parts = [];
    const doc = node.ownerDocument || document;
    const walker = doc.createTreeWalker(node, 4 /* SHOW_TEXT */);
    let n;
    while ((n = walker.nextNode())) {
      const p = n.parentElement;
      if (!p || p.closest(`${OUR_UI}, script, style`) || (skipInteractive && p.closest(INTERACTIVE))) continue;
      const t = n.nodeValue.replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    return skipInteractive ? parts.join(' | ') : parts.join(' ');
  }

  function rowContainer(e) {
    const tr = e.closest('tr');
    if (tr) return tr;
    let node = e;
    for (let i = 0; i < 12; i++) {
      const parent = node.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      if (new Set(spacedText(parent).match(ORDER_ID_G) || []).size > 1) break;
      node = parent;
    }
    return node;
  }

  function parseDates(text) {
    const out = [];
    const push = (y, m, d) => {
      if (y < 100) y += 2000;
      const dt = new Date(y, m, d, 12);
      if (m >= 0 && dt.getMonth() === m && dt.getDate() === d) out.push(dt);
    };
    for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g)) push(+m[3], +m[1] - 1, +m[2]);
    for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) push(+m[1], +m[2] - 1, +m[3]);
    for (const m of text.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)) {
      push(+m[3], MONTHS.indexOf(m[1].toLowerCase()), +m[2]);
    }
    for (const m of text.matchAll(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(\d{4})\b/gi)) {
      push(+m[3], MONTHS.indexOf(m[2].toLowerCase()), +m[1]);
    }
    for (const m of text.matchAll(/\b(\d{1,3})\s+days?\s+ago\b/gi)) {
      const d = new Date();
      d.setDate(d.getDate() - +m[1]);
      push(d.getFullYear(), d.getMonth(), d.getDate());
    }
    return out;
  }

  // The order date is the earliest date shown in the order's row
  // (ship-by and deliver-by dates always come after it).
  function orderDateOf(e) {
    const now = Date.now();
    const dates = parseDates(spacedText(rowContainer(e))).filter(
      (d) => d.getTime() <= now + 86400000 && d.getTime() >= now - 400 * 86400000
    );
    if (!dates.length) return '';
    return localDay(new Date(Math.min(...dates.map((d) => d.getTime()))));
  }

  // The row's "Deliver by" date (the latest one, if it's a range).
  function deliverByOf(e) {
    const text = spacedText(rowContainer(e));
    const m = text.match(/deliver(?:y)?\s*(?:by|date)[^0-9a-z]*(?:date)?[:\s]*([\s\S]{0,60})/i);
    if (!m) return '';
    const dates = parseDates(m[1]);
    if (!dates.length) return '';
    return localDay(new Date(Math.max(...dates.map((d) => d.getTime()))));
  }

  // Delivered already, or still on its way? (from the row's status text, not links)
  function deliveryOf(e) {
    const text = spacedText(rowContainer(e), true);
    if (/\b(?:in transit|out for delivery|not yet delivered|awaiting delivery|delivery attempted|shipped,? not delivered)\b/i.test(text)) return 'inTransit';
    if (/\bdelivered\b/i.test(text)) return 'delivered';
    return '';
  }

  // A return/refund label shown in the order's row on the orders list.
  function rowReturn(id) {
    const a = anchors.get(id);
    if (!a || !a.isConnected || !globalThis.__nudgeFindReturn) return null;
    return globalThis.__nudgeFindReturn(spacedText(rowContainer(a), true));
  }

  function marketplaceFor(id) {
    const a = anchors.get(id);
    const text = a && a.isConnected ? spacedText(rowContainer(a)) : '';
    const m = text.match(/sales channel:?\s*(amazon\.[a-z.]+)/i);
    const channel = m ? m[1] : 'amazon.com';
    for (const [re, mp] of MARKETPLACES) if (re.test(channel)) return mp;
    return 'ATVPDKIKX0DER';
  }

  // Capture the row before asynchronous checks. A detached row no longer
  // has a sales channel, so recomputing it later can silently default to US.
  let sendingOrder = null;
  const listChanged = () => ({ status: 'error', fatal: true, unrecorded: true, detail: 'The orders list changed. Check the current list and start again.' });
  const orderContext = (id) => ({
    id, button: buttons.get(id), anchor: anchors.get(id), marketplaceId: marketplaceFor(id), href: location.href,
  });

  function stillOnOrder(order) {
    if (!order || !isListPage() || onCanceledTab() || location.href !== order.href) return false;
    const { id, button, anchor } = order;
    if (!button?.isConnected || !anchor?.isConnected || buttons.get(id) !== button || anchors.get(id) !== anchor) return false;
    // Plain table cells contain our own label as well as the order number.
    const current = spacedText(anchor).match(ORDER_ID) || (anchor.getAttribute('href') || '').match(ORDER_ID);
    return current?.[0] === id && marketplaceFor(id) === order.marketplaceId;
  }

  // ---------- toolbar button ----------
  function makeLauncher() {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'nudge-launcher';
    b.setAttribute('data-nudge-ui', '');
    b.innerHTML = '<span data-dot></span><span data-label>Request Reviews</span>';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (inBatch) {
        stopRequested = true; // stops after the current order
        renderLauncher();
      } else if (busy) {
        notice('Busy – wait for the current order to finish.', 'info');
      } else if (e.altKey) {
        diagnose(); // Option-click: read-only check of labels against Amazon
      } else {
        runBatch();
      }
    });
    return b;
  }

  // Copy the look of Amazon's own toolbar button (e.g. "Refresh"), so ours matches.
  function styleLike(b, ref) {
    const s = {
      fontFamily: '"Amazon Ember", Arial, sans-serif',
      fontSize: '15px',
      fontWeight: '400',
      lineHeight: '20px',
      color: '#0f1111',
      backgroundColor: '#ffffff',
      border: '1px solid #888c8c',
      borderRadius: '100px',
      paddingLeft: '16px',
      paddingRight: '16px',
      height: '34px',
      marginLeft: '8px',
    };
    if (ref) {
      const src = (ref.shadowRoot && ref.shadowRoot.querySelector('button')) || ref;
      const cs = getComputedStyle(src);
      const ok = (v) => v && v !== 'auto' && v !== 'normal' && v !== '0px' && v !== 'rgba(0, 0, 0, 0)';
      for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor', 'borderRadius', 'paddingLeft', 'paddingRight', 'height']) {
        if (ok(cs[k])) s[k] = cs[k];
      }
      if (cs.borderTopWidth && cs.borderTopWidth !== '0px' && cs.borderTopStyle !== 'none') {
        s.border = `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`;
      }
      const parent = ref.parentElement;
      const gap = parent ? parseFloat(getComputedStyle(parent).columnGap) : 0;
      const ml = parseFloat(getComputedStyle(ref).marginLeft);
      s.marginLeft = gap > 0 ? '0px' : ml > 0 ? `${ml}px` : '8px';
    }
    Object.assign(b.style, s, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '8px',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
      verticalAlign: 'middle',
      boxSizing: 'border-box',
      marginTop: '0',
      marginBottom: '0',
    });
  }

  function placeLauncher(toolbar) {
    if (!launcher) launcher = makeLauncher();
    const ref = toolbar.refresh || toolbar.prefs || null;
    if (ref) {
      if (!launcher.isConnected || launcher.previousElementSibling !== ref) {
        ref.insertAdjacentElement('afterend', launcher);
        styleLike(launcher, ref);
      }
      launcher.classList.remove('nudge-floating');
    } else if (!launcher.classList.contains('nudge-floating') || !launcher.isConnected) {
      document.body.appendChild(launcher);
      styleLike(launcher, null);
      launcher.classList.add('nudge-floating');
      Object.assign(launcher.style, { position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483000', marginLeft: '0', boxShadow: '0 2px 8px rgba(0,0,0,.15)' });
    }
    renderLauncher();
  }

  function renderLauncher() {
    if (!launcher) return;
    const label = launcher.querySelector('[data-label]');
    const dot = launcher.querySelector('[data-dot]');
    label.textContent =
      stopRequested && busy
        ? 'Stopping…'
        : checkingReturns
          ? `Checking returns…${inBatch ? ' · Stop' : ''}`
          : inBatch && progress && progress.check
          ? `${progress.page > 1 ? `Page ${progress.page} · ` : ''}Checking ${progress.i} of ${progress.n} with Amazon · Stop`
          : inBatch && progress && !progress.n
          ? `Opening page ${progress.page} · Stop`
          : inBatch && progress
          ? `${progress.page > 1 ? `Page ${progress.page} · ` : ''}Sending ${progress.i} of ${progress.n} · Stop`
          : inBatch
            ? 'Starting… · Stop'
            : busy
              ? 'Working…'
              : 'Request Reviews';
    // Working: a spinning ring, so a click is answered right away. Idle with a problem: a red dot.
    const working = busy || checkingReturns;
    Object.assign(dot.style, {
      display: working || attention ? 'inline-block' : 'none',
      boxSizing: 'border-box',
      width: working ? '14px' : '8px',
      height: working ? '14px' : '8px',
      borderRadius: '50%',
      border: working ? '2px solid rgba(0, 113, 133, .25)' : '0',
      borderTopColor: working ? '#007185' : '',
      background: working ? 'transparent' : '#cc0c39',
      animation: working ? 'nudge-spin .8s linear infinite' : 'none',
      flex: 'none',
    });
    launcher.setAttribute('aria-busy', working ? 'true' : 'false');
    launcher.style.cursor = busy && !inBatch ? 'progress' : 'pointer';
    launcher.title = inBatch
      ? 'Click to stop after the current order'
      : `Send review requests to every order Amazon says can be requested.${launcher.dataset.status ? `\nLast: ${launcher.dataset.status.replace(/\u00a0/g, ' ')}` : ''}\nOption-click: check the labels against Amazon (read-only).`;
  }

  // Last message, kept on the button (hover to see it).
  function setStatus(text) {
    if (!launcher) return;
    launcher.dataset.status = text;
    renderLauncher();
  }

  // ---------- per-order popup ----------
  function positionPop() {
    if (!pop || pop.hidden) return;
    const anchor = buttons.get(popId);
    if (!anchor?.isConnected) return closePop();
    const r = anchor.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    if (r.bottom < 0 || r.top > vh) return closePop();
    const gap = 9;
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const above = r.bottom + gap + h > vh - 8 && r.top > vh - r.bottom;
    const left = Math.max(8, Math.min(r.left - 12, vw - w - 8));
    const top = above ? r.top - h - gap : r.bottom + gap;
    pop.dataset.side = above ? 'above' : 'below';
    pop.style.left = `${left}px`;
    pop.style.top = `${Math.max(8, Math.min(top, vh - h - 8))}px`;
    pop.style.setProperty('--tip', `${Math.max(14, Math.min(w - 14, r.left + r.width / 2 - left))}px`);
  }

  function buildPop() {
    if (pop && pop.isConnected) return;
    pop = el('div');
    pop.id = 'nudge-pop';
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-labelledby', 'nudge-pop-heading');
    pop.innerHTML = `
      <div class="nudge-pop-head"><span id="nudge-pop-heading" class="nudge-pop-title"></span><button type="button" class="nudge-x" aria-label="Close">×</button></div>
      <div class="nudge-pop-line"></div>
      <button type="button" class="nudge-pop-action"></button>`;
    document.body.appendChild(pop);
    pop.querySelector('.nudge-x').addEventListener('click', closePop);
    pop.querySelector('.nudge-pop-action').addEventListener('click', () => {
      const id = popId;
      closePop();
      if (id) runFromUi(id);
    });
  }

  function renderPop() {
    const btn = buttons.get(popId);
    if (!btn) return closePop();
    const x = explain(lastStatuses[popId], btn, localDay());
    pop.dataset.tone = x.tone;
    pop.querySelector('.nudge-pop-title').textContent = x.title;
    pop.querySelector('.nudge-pop-line').textContent = x.line || '';
    const action = pop.querySelector('.nudge-pop-action');
    action.hidden = !x.action || busy;
    action.textContent = x.action || '';
    positionPop();
  }

  function openPop(id) {
    buildPop();
    popId = id;
    pop.hidden = false;
    renderPop();
    for (const b of buttons.values()) paintOne(b);
  }
  function closePop() {
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    const b = buttons.get(popId);
    popId = null;
    if (b) paintOne(b);
  }

  // ---------- page scan ----------
  function removeOurUi() {
    for (const b of buttons.values()) (b.parentElement && b.parentElement.hasAttribute('data-nudge-ui') ? b.parentElement : b).remove();
    buttons.clear();
    anchors.clear();
    if (launcher) launcher.remove();
    closePop();
  }

  function makeButton(row) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.nudgeId = row.id;
    b.dataset.nudgeUrl = row.url;
    b.dataset.nudgeDate = orderDateOf(row.anchor);
    b.dataset.nudgeDeliverBy = deliverByOf(row.anchor);
    b.dataset.nudgeDelivery = deliveryOf(row.anchor);
    paintOne(b);
    b.addEventListener('click', onRowClick);
    // Keep clicks from reaching Amazon's row (which might open the order).
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'touchstart']) b.addEventListener(type, (e) => e.stopPropagation());
    return b;
  }

  let scanning = false;
  async function scan() {
    if (scanning || !document.body) return;
    scanning = true;
    try {
      const onList = isListPage();
      if (onList && onCanceledTab()) {
        if (inBatch) stopRequested = true;
        removeOurUi();
        return;
      }
      const found = onList ? scanPage() : { rows: [], hasAmazonRequestButton: false, toolbar: {} };
      if (!onList || found.hasAmazonRequestButton || (!found.rows.length && !busy)) {
        if (!busy) removeOurUi();
        return;
      }
      placeLauncher(found.toolbar);
      let added = false;
      for (const row of found.rows) {
        anchors.set(row.id, row.anchor);
        const existing = buttons.get(row.id);
        if (existing && existing.isConnected) continue;
        const b = makeButton(row);
        // On its own line right under the order number, so every row lines up.
        const line = document.createElement('div');
        line.setAttribute('data-nudge-ui', '');
        Object.assign(line.style, { display: 'block', margin: '4px 0 2px', padding: '0', lineHeight: '22px', textAlign: 'left' });
        line.appendChild(b);
        if (/^(TD|TH|LI)$/.test(row.anchor.tagName)) row.anchor.appendChild(line);
        else row.anchor.insertAdjacentElement('afterend', line);
        buttons.set(row.id, b);
        added = true;
        // A return or refund in the row itself, or on the returns lists already read: mark it right away.
        const rec = lastStatuses[row.id];
        if (!(rec && FINAL_STATUSES.includes(rec.status))) {
          const ret = rowReturn(row.id);
          if (ret) send({ type: 'markReturn', orderId: row.id, detail: `Orders list shows "${ret.phrase}".`, returnKind: ret.returnKind, orderDate: b.dataset.nudgeDate || null, closesOn: closesOn(b) || null });
          else if (returnsList && returnsList.ids.has(row.id)) send(returnMark(row.id, b));
        }
      }
      if (added) {
        await repaintAll();
        kickChecks();
      }
    } finally {
      scanning = false;
    }
  }

  // ---------- sending one order ----------
  // Resolves with the order's record once the background has saved a result for
  // it (after t0), or a timeout result. Never hangs.
  function waitForResult(id, t0) {
    return new Promise((resolve) => {
      let done = false;
      const check = async () => {
        if (done) return;
        try {
          const { statuses = {} } = await get(['statuses']);
          const rec = statuses[id];
          if (rec && rec.checkedAt >= t0) finish(rec);
        } catch (e) {
          /* storage unavailable (extension reloaded): the timer below still ends the wait */
        }
      };
      const onChange = (changes, area) => {
        if ((!area || area === 'local') && changes.statuses) check();
      };
      const poll = setInterval(check, 2000);
      const timer = setTimeout(async () => {
        await send({ type: 'abortJob', orderId: id });
        await check();
        finish({ status: 'error', fatal: true, detail: 'Timed out waiting for Amazon.' });
      }, RESULT_TIMEOUT_MS);
      function finish(rec) {
        if (done) return;
        done = true;
        clearInterval(poll);
        clearTimeout(timer);
        try {
          api.storage.onChanged.removeListener(onChange);
        } catch (e) {
          /* extension reloaded */
        }
        resolve(rec);
      }
      try {
        api.storage.onChanged.addListener(onChange);
      } catch (e) {
        /* extension reloaded: polling and the timer still work */
      }
      check();
    });
  }

  function notStarted(res) {
    if (res && res.reason === 'final' && res.record) return res.record; // already finished (maybe in another tab): nothing to send
    const detail = !res
      ? "The extension didn't respond. Reload this page and try again."
      : res.reason === 'busy'
        ? 'Another order is still being processed (maybe in another tab). Try again in a minute.'
        : res.reason;
    return { status: 'error', fatal: true, detail, unrecorded: true };
  }

  // Every message about a job carries its id, so a late message from an earlier
  // order can never move or finish the next one.
  const startJob = (id, b, mode) =>
    send({ type: 'runJob', job: { orderId: id, url: b.dataset.nudgeUrl, orderDate: b.dataset.nudgeDate || null, closesOn: closesOn(b) || null, mode, marketplaceId: sendingOrder.marketplaceId } });
  const reportJob = (jobId, result) => send({ type: 'jobResult', jobId, result });
  const stageJob = async (jobId, stage, note) => (await send({ type: 'stage', jobId, stage, note })) === true;

  // Resolves with `value` if `promise` hasn't settled after `ms`.
  const withTimeout = (promise, ms, value) => Promise.race([promise, sleep(ms).then(() => value)]);

  // An invisible frame on this page for loading Amazon's own pages.
  function makeFrame() {
    const f = document.createElement('iframe');
    f.setAttribute('data-nudge-ui', '');
    f.setAttribute('aria-hidden', 'true');
    f.setAttribute('tabindex', '-1');
    f.title = 'ReviewNudge (hidden)';
    // Amazon's page needs scripts and same-origin access; no popups, no dialogs,
    // and it can't navigate this page.
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    Object.assign(f.style, { position: 'fixed', left: '0', top: '0', width: '1280px', height: '900px', opacity: '0', pointerEvents: 'none', border: '0', zIndex: '-1' });
    document.body.appendChild(f);
    return f;
  }

  // 'continue' once Amazon's page is readable; 'blocked' if Amazon refuses to be shown in a frame.
  function realFrameLoader(frame, url) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        frame.removeEventListener('load', onLoad);
        resolve(r);
      };
      const onLoad = () => {
        let href = '';
        try {
          const d = frame.contentDocument;
          if (!d) return finish('blocked');
          href = d.location ? d.location.href : '';
        } catch (e) {
          return finish('blocked'); // cross-origin: Amazon sent us elsewhere
        }
        if (!href || href === 'about:blank') return; // not our page yet
        finish(href.startsWith(`${location.origin}/`) ? 'continue' : 'blocked');
      };
      const timer = setTimeout(() => finish('blocked'), FRAME_LOAD_TIMEOUT_MS);
      frame.addEventListener('load', onLoad);
      frame.src = url;
    });
  }

  // How amazon-pages.js reads and drives the invisible frame. With a jobId it can
  // move that job forward; kill() makes every later step a no-op.
  function frameIo(frame, startUrl, jobId) {
    let currentUrl = startUrl;
    let dead = false;
    return {
      frame: true,
      dead: () => dead,
      kill: () => {
        dead = true;
      },
      doc: () => {
        try {
          return frame.contentDocument;
        } catch (e) {
          return null;
        }
      },
      url: () => {
        try {
          const h = frame.contentDocument.location.href;
          return h && h !== 'about:blank' ? h : currentUrl;
        } catch (e) {
          return currentUrl;
        }
      },
      navigate: async (u) => {
        if (dead) return 'blocked';
        currentUrl = u;
        return frameLoader(frame, u);
      },
      setStage: async (stage, note) => !dead && !!jobId && stillOnOrder(sendingOrder) && stageJob(jobId, stage, note),
      report: async (result) => (!dead && jobId ? reportJob(jobId, result) : false),
    };
  }

  // Seller Central's own "Manage Returns" link, if this page has one (works in
  // every region and uses the seller's own marketplaces).
  function menuReturnsUrl() {
    for (const e of allElements()) {
      if (e.tagName !== 'A' || e.closest(OUR_UI)) continue;
      const href = e.getAttribute('href') || '';
      if (!/return/i.test(href) || !/^manage (?:seller fulfilled )?returns$/i.test(labelOf(e))) continue;
      try {
        const u = new URL(href, location.href);
        if (u.origin === location.origin) return u.href;
      } catch (err) {
        /* not a usable link */
      }
    }
    return '';
  }

  // Every order on Manage Returns (any status: requested, pending, approved,
  // completed…) and on Manage FBA returns, read in an invisible frame.
  // { ok, ids, sfIds, fbaIds, fba: 'read' | 'none' | 'failed', via } or
  // { ok: false, why, ids } (ids = whatever could be read) or { blocked, why }.
  async function readReturnsList() {
    const whys = [];
    // Different layouts can expose different subsets. Keep every positive match,
    // including pages read before a later timeout.
    const sf = new Set();
    const fbaSeen = new Set();
    const menu = menuReturnsUrl();
    const urls = [menu, ...RETURNS_URLS.map((p) => `${location.origin}${p}`)].filter((u, i, all) => u && all.indexOf(u) === i);
    for (const url of urls) {
      const frame = makeFrame();
      const io = frameIo(frame, url);
      try {
        if ((await io.navigate(url)) === 'blocked') {
          whys.push("the returns page couldn't be opened");
          continue;
        }
        const r = await withTimeout(globalThis.__nudgeReadReturns(io, sf), RETURNS_READ_TIMEOUT_MS, { ok: false, why: 'the returns list took too long' });
        if (r.blocked) return { ...r, sfIds: [...sf] };
        if (!r.ok) {
          whys.push(r.why);
          continue;
        }
        r.via = url === menu ? "Seller Central's Manage Returns link" : /gp\/returns/.test(url) ? 'the classic Manage Returns page' : 'the Manage Returns page';
        r.sfIds = [...sf];
        // FBA returns live on their own page, one click away. Silent when the
        // account has no FBA returns page; reported when it has one that can't be read.
        const fba = await withTimeout(globalThis.__nudgeReadFbaReturns(io, fbaSeen), RETURNS_READ_TIMEOUT_MS, { ok: false, why: 'the FBA returns list took too long' }).catch((e) => ({
          ok: false,
          why: e && e.message,
        }));
        if (fba.blocked) return { ...fba, sfIds: [...sf], fbaIds: [...fbaSeen] };
        r.fbaIds = [...fbaSeen];
        r.ids = r.sfIds.concat(r.fbaIds);
        r.fba = fba.ok ? 'read' : fba.missing ? 'none' : 'failed';
        r.fbaInfo = fba; // for the diagnostic
        return r;
      } catch (e) {
        whys.push(`unexpected problem: ${e && e.message}`);
      } finally {
        io.kill();
        frame.remove();
      }
    }
    return { ok: false, why: whys[whys.length - 1] || 'unknown', ids: [...sf] };
  }

  const returnMark = (id, b) => ({
    type: 'markReturn',
    orderId: id,
    detail: returnsList && returnsList.fbaIds.has(id) && !returnsList.sfIds.has(id) ? 'This order has a return on Manage FBA returns.' : 'This order has a return request on Manage Returns.',
    returnKind: 'return',
    orderDate: (b && b.dataset.nudgeDate) || null,
    closesOn: (b && closesOn(b)) || null,
  });

  // Makes sure the returns lists are fresh, and marks matching orders on this page.
  // Best effort: whatever could be read is used, and a list that couldn't be read
  // in full is noted in the run's summary. A CAPTCHA or sign-in page stops everything.
  async function ensureReturns() {
    if (returnsList && Date.now() - returnsList.at < RETURNS_REFRESH_MS) {
      if (returnsList.failed) returnsUnread = 'sf';
      else if (returnsList.fbaFailed && !returnsUnread) returnsUnread = 'fba';
      return { ok: !returnsList.failed && !returnsList.fbaFailed, why: returnsList.failed || returnsList.fbaFailed };
    }
    checkingReturns = true;
    renderLauncher();
    let r;
    try {
      r = await readReturnsList();
    } finally {
      checkingReturns = false;
      renderLauncher();
    }
    await rememberReturns(r);
    if (r.blocked) return { ok: false, blocked: true, why: r.why };
    return { ok: !returnsList.failed && !returnsList.fbaFailed, why: returnsList.failed || returnsList.fbaFailed };
  }

  async function rememberReturns(r) {
    // A later, narrower list can't undo an observed return, even on a page
    // we have not visited yet. The diagnostic shares this same cache.
    const sfIds = new Set(returnsList?.sfIds);
    const fbaIds = new Set(returnsList?.fbaIds);
    for (const id of r.sfIds || r.ids || []) sfIds.add(id);
    for (const id of r.fbaIds || []) fbaIds.add(id);
    returnsList = {
      at: r.blocked ? 0 : Date.now(), // require a fresh read after a challenge
      ids: new Set([...sfIds, ...fbaIds]),
      sfIds,
      fbaIds,
      failed: r.ok ? '' : r.why || 'unknown',
      fbaFailed: r.ok && r.fba === 'failed' ? (r.fbaInfo && r.fbaInfo.why) || 'unknown' : '',
    };
    if (returnsList.failed) returnsUnread = 'sf';
    else if (returnsList.fbaFailed && !returnsUnread) returnsUnread = 'fba';
    const { statuses = {} } = await get(['statuses']);
    for (const [id, b] of buttons) {
      const rec = statuses[id];
      if (returnsList.ids.has(id) && !(rec && FINAL_STATUSES.includes(rec.status))) await send(returnMark(id, b));
    }
    await repaintAll();
  }

  const RETURNS_NOTES = {
    sf: "Manage Returns couldn't be read in full, so returns not shown on the orders page may not have been skipped.",
    fba: "Manage FBA returns couldn't be read, so FBA returns not shown on the orders page may not have been skipped.",
  };

  // Firefox runs content-script fetch() as the extension; content.fetch() sends
  // it as the page itself, like Chrome and Safari do by default. (No AbortSignal
  // is passed: Firefox can't hand one to the page. Time limits use withTimeout.)
  const pageFetch = (url, opts) =>
    globalThis.content && typeof globalThis.content.fetch === 'function' ? globalThis.content.fetch(url, opts) : fetch(url, opts);

  function csrfToken() {
    const m = document.querySelector('meta[name="anti-csrftoken-a2z"], meta[name*="csrf" i]');
    return m ? m.getAttribute('content') : '';
  }

  const solicitationUrl = (id, marketplaceId = sendingOrder?.id === id ? sendingOrder.marketplaceId : marketplaceFor(id)) =>
    `${location.origin}/messaging/api/solicitations/${encodeURIComponent(id)}/productReviewAndSellerFeedback?marketplaceId=${marketplaceId}&isReturn=false`;
  const SIGNED_OUT = 'Seller Central asked you to sign in again. Nothing more was sent.';

  // The same request Amazon's "Yes" button sends on its Request a Review page.
  // Returns Amazon's answer, or { notProcessed } when Amazon clearly didn't take
  // it, or { maybe } when it may have gone through but the reply was lost.
  function postReviewRequest(id, marketplaceId) {
    // The deadline covers the body too. A timed-out fetch may still complete.
    return withTimeout(postAndRead(id, marketplaceId), POST_TIMEOUT_MS, { maybe: true, timedOut: true, why: 'no answer in time' });
  }

  async function postAndRead(id, marketplaceId) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const token = csrfToken();
    if (token) headers['anti-csrftoken-a2z'] = token;
    let resp;
    try {
      resp = await pageFetch(solicitationUrl(id, marketplaceId), { method: 'POST', credentials: 'include', headers, body: '{}', redirect: 'manual' });
    } catch (e) {
      return { maybe: true, why: 'the connection dropped' };
    }
    if (resp.type === 'opaqueredirect' || resp.status === 0 || (resp.status >= 300 && resp.status < 400)) {
      return { signedOut: true }; // redirected to sign-in before the request was handled
    }
    let data = null;
    try {
      data = await resp.json();
    } catch (e) {
      /* not JSON */
    }
    if (data && data.isSuccess === true) return { status: 'sent', detail: 'Amazon accepted the review request.' };
    const reason = data && typeof data.ineligibleReason === 'string' ? data.ineligibleReason : '';
    if (/ALREADY|DUPLICATE/i.test(reason)) return { status: 'already', detail: 'Amazon already sent one for this order.' };
    if (/WINDOW|TIME/i.test(reason)) return { status: 'notEligible', detail: "Outside Amazon's 5–30 day window" };
    if (reason) {
      // A reason we don't recognize is never guessed at: Amazon's own page is read for the real answer.
      const words = reason.replace(/^REVIEW_REQUEST_/, '').replace(/_/g, ' ').toLowerCase();
      return { notProcessed: true, why: `Amazon said "${words}"` };
    }
    if (resp.status >= 400 && resp.status < 500) return { notProcessed: true, why: `Amazon answered ${resp.status}` };
    return { maybe: true, why: `Amazon answered ${resp.status}` }; // 5xx or an unreadable success: may have gone through
  }

  let fastFailures = 0;

  async function saveSettings() {
    try {
      await api.storage.local.set({ settings });
    } catch (e) {
      /* extension reloaded */
    }
  }

  async function rememberFrameBlocked() {
    if (settings.frameBlocked) return;
    settings.frameBlocked = true;
    settings.switchedDay = localDay();
    await saveSettings();
  }

  // Quick send: the same request Amazon's Yes button sends.
  async function runFast(id, b) {
    const t0 = Date.now();
    const res = await startJob(id, b, 'fast');
    if (!res || !res.ok) return notStarted(res);
    const job = res.jobId;

    const rowRet = rowReturn(id);
    if (rowRet) {
      await reportJob(job, { status: 'skippedReturn', detail: `Orders list shows "${rowRet.phrase}".`, returnKind: rowRet.returnKind });
      return waitForResult(id, t0);
    }
    // Returns were already ruled out by Manage Returns (runOne) and the row's own label.

    // Recorded before sending, so a request is never sent twice by accident.
    if (!(await stageJob(job, 'confirmPage')) || !(await stageJob(job, 'clickedYes'))) {
      await reportJob(job, { status: 'error', fatal: true, notProcessed: true, detail: 'Lost contact with the extension. Nothing was sent.' });
      return waitForResult(id, t0);
    }
    if (!stillOnOrder(sendingOrder)) {
      const stopped = listChanged();
      await reportJob(job, { ...stopped, notProcessed: true });
      return stopped;
    }
    let r = await postReviewRequest(id, sendingOrder.marketplaceId);
    if (r.maybe) {
      // The request may have gone through. Ask Amazon (read-only) before anything else.
      const c = await checkOne(id);
      if (c.answer === 'already') {
        r = { status: 'sent', detail: 'Amazon confirmed the review request went through.' };
      } else if (r.timedOut) {
        r = { status: 'unknown', fatal: true, detail: 'The request timed out and may still go through. Check this order in Seller Central.' };
      } else if (c.answer === 'eligible') {
        r = { notProcessed: true, why: r.why };
      } else if (c.answer === 'notEligible') {
        r = { status: 'notEligible', detail: c.detail };
      } else {
        r = { status: 'error', detail: `Amazon didn't answer clearly (${r.why}) after the request was sent. Check this order in Seller Central.` };
      }
    }
    if (r.signedOut) {
      await reportJob(job, { status: 'error', fatal: true, notProcessed: true, detail: SIGNED_OUT });
      await waitForResult(id, t0);
      return { status: 'error', fatal: true, unrecorded: true, detail: SIGNED_OUT };
    }
    if (r.notProcessed) {
      await reportJob(job, { status: 'error', notProcessed: true, detail: `Quick send didn't work (${r.why}).` });
      await waitForResult(id, t0);
      if (++fastFailures >= 2 && settings.method === 'fast') {
        settings.method = 'page';
        settings.switchedDay = localDay();
        await saveSettings();
      }
      return { usePage: true };
    }
    fastFailures = 0;
    await reportJob(job, r);
    return waitForResult(id, t0);
  }

  // Amazon's pages in a background tab.
  async function runInTab(id, b) {
    const t0 = Date.now();
    const res = await startJob(id, b, 'tab');
    if (!res || !res.ok) return notStarted(res);
    return waitForResult(id, t0);
  }

  // Amazon's pages in the invisible frame: order page → Request a Review page → Yes.
  async function runInFrame(id, b) {
    const t0 = Date.now();
    const res = await startJob(id, b, 'frame');
    if (!res || !res.ok) return notStarted(res);
    const frame = makeFrame();
    const io = frameIo(frame, b.dataset.nudgeUrl, res.jobId);
    let outcome;
    try {
      const first = await io.navigate(b.dataset.nudgeUrl);
      outcome =
        first === 'blocked'
          ? 'blocked'
          : await withTimeout(globalThis.__nudgeDrive({ orderId: id, stage: 'start', marketplaceId: sendingOrder.marketplaceId }, io), RESULT_TIMEOUT_MS, 'timeout');
    } catch (e) {
      await io.report({ status: 'error', detail: `Unexpected problem: ${e && e.message}` });
    } finally {
      io.kill(); // a slow page that answers later can't touch the next order
      frame.remove();
    }
    if (outcome === 'blocked') {
      await rememberFrameBlocked();
      if (await send({ type: 'cancelJob', orderId: id, jobId: res.jobId })) return { useTab: true };
    }
    if (outcome === 'timeout') await send({ type: 'abortJob', orderId: id });
    return waitForResult(id, t0);
  }

  // Stop was clicked before this order's request went out: nothing was sent.
  const STOPPED = { status: 'stopped', unrecorded: true };

  // One order: returns first, then Amazon's answer (read-only), then the send,
  // by the best working way: quick send → Amazon's page (invisible) → Amazon's
  // page in a background tab.
  async function runOne(id, order) {
    if (!stillOnOrder(order)) return listChanged();
    const b = order.button;
    sendingOrder = order;
    if (!b.dataset.nudgeDate && anchors.get(id)) b.dataset.nudgeDate = orderDateOf(anchors.get(id));
    working.add(id);
    closePop();
    const done = async (rec) => {
      sendingOrder = null;
      working.delete(id);
      await repaintAll();
      return rec;
    };
    await repaintAll();
    // Best effort: an unreadable list doesn't stop sending. A CAPTCHA or sign-in page does.
    const ret = await ensureReturns();
    if (ret.blocked) {
      return done({ status: 'error', fatal: true, unrecorded: true, detail: `${ret.why} while reading Manage Returns, so ReviewNudge stopped. Nothing more was sent.` });
    }
    if (!stillOnOrder(order)) return done(listChanged());
    if (stopRequested) return done(STOPPED);
    if (returnsList.ids.has(id)) {
      await send(returnMark(id, b));
      const { statuses = {} } = await get(['statuses']);
      return done(statuses[id] || { status: 'skippedReturn', returnKind: 'return' });
    }
    // Ask Amazon first (read-only, a fraction of a second). Only an order Amazon
    // says can be requested is sent; the date estimate is used only if Amazon's
    // answer can't be read at all.
    const { statuses: known = {} } = await get(['statuses']);
    const k = known[id];
    if (!(k && k.status === 'eligible' && k.verifiedDay === localDay()) && !checksOff()) {
      let answer = await lookUp(id);
      if (answer === null) {
        await sleep(1000);
        answer = await lookUp(id); // one retry
      }
      if (answer === 'signedOut') return done({ status: 'error', fatal: true, unrecorded: true, detail: SIGNED_OUT });
      if (answer === 'already' || answer === 'notEligible') {
        const { statuses: now = {} } = await get(['statuses']);
        return done(now[id] || { status: answer });
      }
    }
    if (!stillOnOrder(order)) return done(listChanged());
    if (stopRequested) return done(STOPPED);
    let rec = settings.method === 'fast' ? await runFast(id, b) : { usePage: true };
    if (rec.usePage && !stillOnOrder(order)) return done(listChanged());
    if (rec.usePage && stopRequested) return done(STOPPED);
    if (rec.usePage) rec = settings.frameBlocked ? { useTab: true } : await runInFrame(id, b);
    if (rec.useTab && !stillOnOrder(order)) return done(listChanged());
    if (rec.useTab && stopRequested) return done(STOPPED);
    if (rec.useTab) rec = await runInTab(id, b);
    return done(rec);
  }

  // ---------- confirming each order with Amazon ----------
  // Saved results are a fallback, not the answer. Each order that isn't finished
  // or past its window is looked up once a day with a plain GET of the same Amazon
  // address the Yes button posts to: the same check Amazon's own Request a Review
  // page makes. A GET never sends anything. It's a small data request (no page
  // load), so a page of 100 orders takes under a minute. Anything that isn't a
  // clear answer changes nothing.
  const CHECK_GAP_MS = [250, 550];
  const CHECK_TIMEOUT_MS = 8000;
  const CHECK_GIVE_UP = 5; // unreadable replies in a row before lookups pause…
  const CHECK_PAUSE_MS = 10 * 60 * 1000; // …for this long
  const RELOOK_MS = 10 * 60 * 1000; // "Needs a look" is asked about again after this long

  function needsCheck(id) {
    const b = buttons.get(id);
    if (!b || !b.isConnected || working.has(id)) return false;
    const today = localDay();
    const rec = lastStatuses[id];
    if (rec && ['sent', 'already', 'skippedReturn', 'closed'].includes(rec.status)) return false;
    if (rec && rec.verifiedDay === today) return false;
    if (rec && rec.lookedAt && Date.now() - rec.lookedAt < RELOOK_MS) return false; // "Needs a look": asked recently
    if (pastByDates(b, today)) return false; // Amazon won't take it; no need to ask
    // Can't have been delivered 5 days ago yet, so Amazon can't accept it.
    if (b.dataset.nudgeDate && daysBetween(b.dataset.nudgeDate, today) < OPENS_AFTER_DELIVERY_DAYS) return false;
    return !rowReturn(id) && !(returnsList && returnsList.ids.has(id));
  }

  // What Amazon's reply says. This is the same check Amazon's own Request a
  // Review page makes before it shows Yes/No:
  //   {"isSuccess":true}                                                → can be sent
  //   {"isSuccess":false,"ineligibleReason":"REVIEW_REQUEST_ALREADY_SENT"} → already requested
  //   {"isSuccess":false,"ineligibleReason":"…"}                          → not now (window, etc.)
  function readCheck(data) {
    if (!data || typeof data !== 'object') return null;
    const reason = typeof data.ineligibleReason === 'string' ? data.ineligibleReason : '';
    if (/ALREADY|DUPLICATE/i.test(reason)) return { answer: 'already' };
    if (data.isSuccess === true || data.isEligible === true) return { answer: 'eligible' };
    if (reason) {
      const words = reason.replace(/^REVIEW_REQUEST_/, '').replace(/_/g, ' ').toLowerCase();
      return { answer: 'notEligible', detail: /WINDOW|TIME/i.test(reason) ? "Outside Amazon's 5–30 day window" : `Amazon: ${words}` };
    }
    return null;
  }

  // One read-only lookup: { answer, detail } · { signedOut } · { answer: null } (unreadable).
  async function checkOne(id) {
    try {
      const resp = await withTimeout(pageFetch(solicitationUrl(id), { method: 'GET', credentials: 'include', headers: { Accept: 'application/json' }, redirect: 'manual' }), CHECK_TIMEOUT_MS, null);
      if (!resp) return { answer: null };
      if (resp.type === 'opaqueredirect' || resp.status === 0 || (resp.status >= 300 && resp.status < 400)) return { signedOut: true };
      let data = null;
      try {
        data = await withTimeout(resp.json(), CHECK_TIMEOUT_MS, null);
      } catch (e) {
        /* not JSON */
      }
      return readCheck(data) || { answer: null };
    } catch (e) {
      return { answer: null };
    }
  }

  let checkRun = null;
  let checkStop = false;
  let checkKick = null;
  let checkPausedUntil = 0; // lookups kept failing: pause them for a while
  let unclearStreak = 0; // unreadable replies in a row, across all lookups
  const checksOff = () => Date.now() < checkPausedUntil;
  // Something the seller starts gives lookups a fresh chance.
  const resumeChecks = () => {
    checkPausedUntil = 0;
    unclearStreak = 0;
  };

  // One lookup, recorded. Returns Amazon's answer ('already' | 'eligible' | 'notEligible'),
  // 'signedOut', or null when the reply couldn't be read.
  async function lookUp(id) {
    const b = buttons.get(id);
    const r = await checkOne(id);
    if (r.signedOut) return 'signedOut';
    if (!r.answer) {
      if (++unclearStreak >= CHECK_GIVE_UP) {
        checkPausedUntil = Date.now() + CHECK_PAUSE_MS;
        unclearStreak = 0;
      }
      return null;
    }
    unclearStreak = 0;
    await send({ type: 'checked', orderId: id, answer: r.answer, detail: r.detail, orderDate: (b && b.dataset.nudgeDate) || null, closesOn: (b && closesOn(b)) || null });
    return r.answer;
  }

  // Looks up the given orders one by one. In a run (inRun) it reports progress,
  // counts what it finds and honours Stop; otherwise it yields to anything the
  // seller starts. Returns { signedOut }.
  async function runChecks(ids, { inRun = false, onProgress = null, onAnswer = null } = {}) {
    let sinceRepaint = 0;
    let signedOut = false;
    for (let i = 0; i < ids.length; i++) {
      if (checksOff()) break;
      if (inRun ? stopRequested : checkStop || busy) break;
      const id = ids[i];
      if (!needsCheck(id)) continue;
      if (onProgress) onProgress(i + 1, ids.length);
      const answer = await lookUp(id);
      if (answer === 'signedOut') {
        signedOut = true; // Seller Central wants a sign-in
        break;
      }
      if (answer && onAnswer) onAnswer(id, answer);
      if (answer && ++sinceRepaint >= 5) {
        sinceRepaint = 0;
        await repaintAll(); // labels update as answers come in
      }
      if (i < ids.length - 1) await sleep(rand(CHECK_GAP_MS[0], CHECK_GAP_MS[1]));
    }
    await repaintAll();
    return { signedOut };
  }

  // Orders that would be sent first, then the ones not expected to be open yet.
  function checkOrder(ids) {
    const today = localDay();
    return ids.filter(needsCheck).sort((x, y) => Number(!viewOf(lastStatuses[x], buttons.get(x), today).batch) - Number(!viewOf(lastStatuses[y], buttons.get(y), today).batch));
  }

  // In the background when the page (or a new page of orders) loads: returns
  // first, so a returned order never shows "Request review", then lookups.
  async function checkAll() {
    if (busy || checkRun || !alive()) return;
    const today = localDay();
    const ids = pageIds();
    const sendable = ids.some((id) => viewOf(lastStatuses[id], buttons.get(id), today).batch);
    if (!sendable && !checkOrder(ids).length) return;
    checkStop = false;
    const run = (async () => {
      const ret = await ensureReturns();
      if (ret.blocked) {
        attention = true;
        renderLauncher();
        return;
      }
      if (checkStop || busy || checksOff()) return;
      await runChecks(checkOrder(pageIds()));
    })()
      .catch(() => {})
      .finally(() => {
        if (checkRun === run) checkRun = null;
        if (checksOff()) kickChecks(checkPausedUntil - Date.now() + 100); // go on once the pause is over
      });
    checkRun = run;
    await run;
  }

  // Stops background checking. Waits for the step in flight: one lookup, or a
  // returns read that's under way (a run needs that list anyway).
  async function stopChecks() {
    clearTimeout(checkKick);
    checkStop = true;
    if (checkRun) await checkRun;
  }

  function kickChecks(ms = 1200) {
    clearTimeout(checkKick);
    checkKick = setTimeout(() => {
      checkAll().catch(() => {});
    }, ms);
  }

  function showOrder(id) {
    const b = buttons.get(id);
    if (!b || !b.isConnected) return;
    const r = b.getBoundingClientRect();
    if (r.top < 0 || r.bottom > window.innerHeight) b.scrollIntoView({ block: 'center' });
    openPop(id);
  }

  // Green pill on success; red pill + popup + notice on trouble. In a run
  // (single = false) the run's summary is the notice.
  function announce(id, rec, single) {
    if (rec.unrecorded) {
      attention = true;
      renderLauncher();
      setStatus(rec.detail);
      if (single) notice(rec.detail, 'err');
      return;
    }
    const warning = single && returnsUnread ? RETURNS_NOTES[returnsUnread] : '';
    if (rec.status === 'sent') {
      if (single) notice(warning ? { title: 'Review requested · Returns check incomplete', detail: warning } : 'Review requested', warning ? 'warn' : 'ok', null, warning ? 12000 : 6000);
    } else if (rec.status === 'error' || rec.status === 'unknown') {
      attention = true;
      renderLauncher();
      showOrder(id);
      if (single) notice(rec.status === 'unknown' ? `Order ${id}: the request may have gone through. Tap to check.` : `Order ${id} didn't go through. Tap to see why.`, 'err', () => showOrder(id));
    } else if (single) {
      showOrder(id); // not eligible / returned / already requested: say why
    }
  }

  function staleScript() {
    notice('ReviewNudge was updated or reloaded. Reload this page to use it.', 'err');
  }

  async function runFromUi(id) {
    if (busy) return notice('Busy – wait for the current order to finish.', 'info');
    const b = buttons.get(id);
    if (!b) return;
    if (!alive()) return staleScript();
    busy = true; // claimed right away, so a second tap can't start another order
    returnsUnread = '';
    renderLauncher();
    const order = orderContext(id);
    let rec = null;
    try {
      await stopChecks();
      resumeChecks();
      const { statuses = {} } = await get(['statuses']);
      lastStatuses = statuses;
      if (viewOf(statuses[id], b, localDay()).final) {
        openPop(id);
        return;
      }
      rec = await runOne(id, order);
    } finally {
      busy = false;
      renderLauncher();
      kickChecks(3000);
    }
    if (!rec) return;
    setStatus([`Order ${id}: ${viewOf(rec.checkedDay ? rec : { ...rec, checkedDay: localDay() }, b, localDay()).label}`, RETURNS_NOTES[returnsUnread]].filter(Boolean).join(' '));
    announce(id, rec, true);
  }

  async function onRowClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const b = e.currentTarget;
    const id = b.dataset.nudgeId;
    if (working.has(id)) return;
    const v = viewOf(lastStatuses[id], b, localDay());
    if (v.act && !busy) return runFromUi(id);
    if (popId === id && pop && !pop.hidden) return closePop();
    openPop(id); // explain the result instead of re-running it
  }

  // ---------- notices at the bottom of the screen ----------
  let toast = null;
  let toastTimer = null;
  // `ms` is how long it stays up; KEEP_OPEN leaves it until it's closed or replaced.
  const KEEP_OPEN = Infinity;
  function notice(text, tone, onClick, ms = tone === 'err' ? 15000 : 6000) {
    if (!toast || !toast.isConnected) {
      toast = el('div');
      toast.id = 'nudge-toast';
      toast.setAttribute('data-nudge-ui', '');
      toast.setAttribute('role', 'status');
      toast.innerHTML = '<span class="nudge-toast-icon" aria-hidden="true"></span><span class="nudge-toast-text"></span><button type="button" class="nudge-x" aria-label="Close">×</button>';
      document.body.appendChild(toast);
      toast.querySelector('.nudge-x').addEventListener('click', (e) => {
        e.stopPropagation();
        toast.hidden = true;
      });
    }
    const box = toast.querySelector('.nudge-toast-text');
    box.textContent = '';
    const lines = typeof text === 'string' ? text.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(↩])/) : [text.title, text.detail];
    for (const line of lines) if (line) box.appendChild(el('span', 'nudge-toast-line', line));
    if (text.next) box.appendChild(el('span', 'nudge-toast-line nudge-next', text.next));
    toast.querySelector('.nudge-toast-icon').textContent = tone === 'ok' ? '✓' : tone === 'warn' || tone === 'err' ? '!' : 'i';
    toast.dataset.tone = tone || 'info';
    toast.onclick = onClick
      ? () => {
          toast.hidden = true;
          onClick();
        }
      : null;
    box.tabIndex = onClick ? 0 : -1;
    if (onClick) box.setAttribute('role', 'button');
    else box.removeAttribute('role');
    box.onkeydown = onClick ? (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toast.click();
      }
    } : null;
    toast.style.cursor = onClick ? 'pointer' : 'default';
    toast.hidden = false;
    clearTimeout(toastTimer);
    toast.classList.remove('nudge-fade');
    if (ms === KEEP_OPEN) return;
    toastTimer = setTimeout(() => {
      toast.classList.add('nudge-fade');
      toastTimer = setTimeout(() => { toast.hidden = true; toast.classList.remove('nudge-fade'); }, 600);
    }, ms);
  }

  // ---------- every eligible order, page after page ----------
  // Orders that haven't opened yet, grouped by the day they should open.
  // `seen` (order → day) collects them across pages during one run.
  function noteUpcoming(seen) {
    const today = localDay();
    for (const [id, b] of buttons) {
      if (!b.isConnected) continue;
      if (viewOf(lastStatuses[id], b, today).group !== 'not eligible yet') continue;
      const opens = opensOn(b);
      if (opens) seen.set(id, opens <= today ? addDays(today, 1) : opens);
    }
    return seen;
  }
  function comingUp(seen = noteUpcoming(new Map())) {
    const byDay = {};
    for (const day of seen.values()) byDay[day] = (byDay[day] || 0) + 1;
    const days = Object.keys(byDay).sort();
    if (!days.length) return '';
    const part = (d) => `${shortDate(d)}${NBSP}(${plural(byDay[d], 'order').replace(' ', NBSP)})`;
    return `Next batch: ${part(days[0])}${days[1] ? `, then ${part(days[1])}` : ''}.`;
  }

  const ONE = { 'returns/refunds skipped': 'return/refund skipped', errors: 'error' };
  function summary(tally) {
    const order = ['sent', 'not eligible yet', 'returns/refunds skipped', 'already requested', 'past 30 days', 'need a look', 'errors'];
    return order
      .filter((k) => tally[k])
      .map((k) => (k === 'sent' ? `Sent ${tally[k]}` : `${tally[k]} ${tally[k] === 1 ? ONE[k] || k : k}`))
      .join(' · ');
  }

  function batchNotice(tally, page, next, warning) {
    const { sent = 0, ...rest } = tally;
    const detail = [page > 1 && plural(page, 'page'), summary(rest)].filter(Boolean).join(' · ');
    if (warning) {
      return {
        title: `${sent} sent · Returns check incomplete`,
        detail: [warning, detail].filter(Boolean).join('\n'),
        next,
      };
    }
    return { title: sent ? `${plural(sent, 'review request')} sent` : 'No review requests sent', detail, next };
  }

  const pageIds = () => [...buttons].filter(([, b]) => b.isConnected).map(([id]) => id);

  // Amazon's own "Next" page button, if there is one and it's enabled.
  function findNextPage() {
    for (const e of allElements()) {
      if (e.closest(OUR_UI) || !isClickable(e)) continue;
      const label = labelOf(e);
      if (!/^next\b/i.test(label) && !/^next page$/i.test(e.getAttribute('aria-label') || '')) continue;
      if (e.disabled || e.hasAttribute('disabled') || e.getAttribute('aria-disabled') === 'true' || e.closest('.a-disabled, [aria-disabled="true"]')) continue;
      return e;
    }
    return null;
  }

  // Clicks Next and waits for a different set of orders to appear.
  async function goToNextPage() {
    const next = findNextPage();
    if (!next) return false;
    const before = pageIds().join(',');
    const inner = next.shadowRoot && next.shadowRoot.querySelector('button, a');
    (inner || next).click();
    const end = Date.now() + NEXT_PAGE_TIMEOUT_MS;
    let last = '';
    let since = 0;
    for (;;) {
      await sleep(POLL_PAGE_MS);
      await scan();
      const now = pageIds().join(',');
      const late = Date.now() >= end;
      if (now && now !== before) {
        if (now !== last) {
          // New orders seen for the first time get their settling time even at the
          // deadline: a hidden tab or a sleeping computer can wake up late.
          if (late && last) return null;
          last = now;
          since = Date.now();
        } else if (Date.now() - since >= PAGE_SETTLE_MS) return true;
      } else if (late) return null; // clicked, but no new orders showed up
    }
  }

  // Purchase dates are sorted, delivery dates aren't. Only stop at the hard
  // order-age limit, not an estimated delivery cutoff, and go on while an order
  // past that limit is still open because of a late deliver-by date.
  function pageReachedOldOrders() {
    const today = localDay();
    const old = pageIds().map((id) => buttons.get(id)).filter((b) => olderThanLimit(b, today));
    return old.length > 0 && old.every((b) => pastByDates(b, today));
  }

  async function runBatch() {
    if (busy) return;
    if (!alive()) return staleScript();
    busy = true;
    inBatch = true;
    stopRequested = false;
    attention = false;
    renderLauncher(); // spinner shows the moment the button is clicked
    closePop();
    if (toast) toast.hidden = true; // the previous run's summary
    returnsUnread = '';
    if (returnsList && (returnsList.failed || returnsList.fbaFailed)) returnsList.at = 0; // retry without dropping known returns
    const initialOrders = pageIds().map(orderContext);
    const tally = {};
    const skipped = new Set(); // orders with a return or refund that would otherwise be sent
    const upcoming = new Map();
    let errorsInARow = 0;
    let stopReason = '';
    let problemId = null; // the order to show when the summary is tapped
    let page = 1;
    let pagesNote = '';
    const count = (group) => (tally[group] = (tally[group] || 0) + 1);
    try {
      await stopChecks(); // lets a lookup or returns read in flight finish
      resumeChecks();
      for (;;) {
        await scan();
        lastStatuses = (await get(['statuses'])).statuses || {};
        // Ask Amazon about every order on this page not yet confirmed today, so the
        // plan comes from Amazon's answers, not from delivery-date estimates.
        const orders = page === 1 ? initialOrders : pageIds().map(orderContext);
        const toCheck = checkOrder(orders.map((order) => order.id));
        if (toCheck.length) {
          const checked = await runChecks(toCheck, {
            inRun: true,
            onProgress: (i, n) => {
              progress = { check: true, i, n, page };
              renderLauncher();
            },
            onAnswer: (id, answer) => {
              if (answer === 'already') count('already requested');
            },
          });
          if (checked.signedOut) {
            stopReason = `Stopped. ${SIGNED_OUT}`;
            attention = true;
            break;
          }
          if (stopRequested) break;
        }
        const { statuses = {} } = await get(['statuses']);
        lastStatuses = statuses;
        const plan = orders.filter(({ id, button }) => viewOf(statuses[id], button, localDay()).batch);
        for (let i = 0; i < plan.length; i++) {
          if (stopRequested) break;
          const { id, button: b } = plan[i];
          const { statuses: now = {} } = await get(['statuses']);
          if (!viewOf(now[id], b, localDay()).batch) continue; // handled meanwhile

          progress = { i: i + 1, n: plan.length, page };
          renderLauncher();
          const rec = await runOne(id, plan[i]);
          if (rec === STOPPED) break;
          if (rec.status === 'skippedReturn') skipped.add(id);
          else if (!rec.unrecorded) count(viewOf(rec.checkedDay ? rec : { ...rec, checkedDay: localDay() }, b, localDay()).group);

          if (rec.fatal) {
            announce(id, rec, false);
            if (!rec.unrecorded) problemId = id;
            stopReason = rec.unrecorded ? `Stopped. ${rec.detail}` : `Stopped at order ${id}.`;
            break;
          }
          if (rec.status === 'error') {
            problemId = id;
            if (++errorsInARow >= 2) {
              announce(id, rec, false);
              stopReason = 'Stopped after 2 errors in a row.';
              break;
            }
          } else {
            errorsInARow = 0;
          }
          if (i < plan.length - 1 && !stopRequested) await sleep(rand(GAP_MIN_MS, GAP_MAX_MS));
        }
        const { statuses: after = {} } = await get(['statuses']);
        lastStatuses = after;
        const today = localDay();
        for (const id of pageIds()) {
          if (after[id] && after[id].status === 'skippedReturn' && !pastByDates(buttons.get(id), today)) skipped.add(id);
        }
        noteUpcoming(upcoming);
        if (stopReason || stopRequested) break;

        // Recheck the list after the pause and before advancing to another page.
        if (pageReachedOldOrders() || page >= MAX_PAGES || !findNextPage()) break;
        progress = { i: 0, n: 0, page: page + 1 };
        renderLauncher();
        await sleep(rand(GAP_MIN_MS, GAP_MAX_MS));
        if (stopRequested) break;
        if (orders.some((order) => !stillOnOrder(order))) {
          stopReason = `Stopped. ${listChanged().detail}`;
          break;
        }
        const moved = await goToNextPage();
        if (!moved) {
          stopReason = "Stopped: the next page of orders didn't load.";
          break;
        }
        page++;
        pagesNote = ` across ${plural(page, 'page')}`;
      }
    } finally {
      const stopped = stopRequested && !stopReason;
      busy = false;
      inBatch = false;
      progress = null;
      stopRequested = false;
      await repaintAll().catch(() => {});
      if (skipped.size) tally['returns/refunds skipped'] = skipped.size;
      const done = summary(tally);
      const head = stopReason ? `${stopReason} ` : stopped ? 'Stopped. ' : done ? 'Done. ' : '';
      const next = comingUp(upcoming);
      const warning = RETURNS_NOTES[returnsUnread];
      const text = `${head}${done ? `${done}${pagesNote}.` : stopReason || stopped ? '' : 'Nothing to send right now.'} ${next} ${warning || ''}`
        .replace(/ {2,}/g, ' ') // plain spaces only: dates keep their no-break spaces
        .trim();
      setStatus(text);
      // Stopped runs retain the specific reason and the order shortcut.
      const completed = !stopReason && !stopped && (done || warning);
      const tone = stopReason || tally.errors ? 'err' : warning ? 'warn' : tally.sent && !stopped ? 'ok' : 'info';
      notice(completed ? batchNotice(tally, page, next, warning) : text, tone, problemId ? () => showOrder(problemId) : null, KEEP_OPEN);
      renderLauncher();
      kickChecks(3000);
    }
  }


  // ---------- diagnostic (Option-click the button) ----------
  // Read-only toward Amazon: sends no review request and changes nothing in
  // Seller Central. Reads both returns lists (the same way a run does) and, for
  // every order on the page, shows the label next to Amazon's own answer (the
  // same lookup the labels use), flagging any disagreement. Fresh answers
  // refresh ReviewNudge's own labels; the text itself is kept nowhere.
  const DIAG_MAX = 100;
  let diagAbort = false;
  const clip = (t, n = 300) => String(t || '').replace(/\s+/g, ' ').replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]').slice(0, n);

  function diagPanel() {
    let p = document.getElementById('nudge-diag');
    if (!p) {
      p = el('div');
      p.id = 'nudge-diag';
      p.setAttribute('data-nudge-ui', '');
      Object.assign(p.style, { position: 'fixed', left: '16px', right: '16px', top: '16px', bottom: '16px', zIndex: '2147483001', background: '#fff', border: '2px solid #232f3e', borderRadius: '8px', padding: '12px', font: '12px/1.4 Menlo, monospace', color: '#0f1111', display: 'flex', flexDirection: 'column', gap: '8px', boxShadow: '0 8px 30px rgba(0,0,0,.3)' });
      p.innerHTML = '<div style="display:flex;justify-content:space-between;font:600 14px Arial"><span>ReviewNudge diagnostic · read-only, nothing is sent</span><span><button type="button" data-copy style="font:14px Arial;margin-right:8px">Copy</button><button type="button" data-close style="font:14px Arial">Close</button></span></div><textarea readonly style="flex:1;width:100%;font:12px/1.4 Menlo,monospace;white-space:pre-wrap"></textarea>';
      const ta = p.querySelector('textarea');
      p.querySelector('[data-close]').addEventListener('click', () => {
        diagAbort = true; // closing the panel stops the diagnostic
        p.remove();
      });
      p.querySelector('[data-copy]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        let ok = false;
        try {
          await navigator.clipboard.writeText(ta.value);
          ok = true;
        } catch (err) {
          ta.focus();
          ta.select();
          try {
            ok = document.execCommand('copy');
          } catch (err2) {
            ok = false;
          }
        }
        btn.textContent = ok ? 'Copied ✓' : 'Press Cmd+C';
        setTimeout(() => (btn.textContent = 'Copy'), 2000);
      });
      // Cmd/Ctrl+A anywhere in the panel selects the panel's text only, not the page.
      p.addEventListener('keydown', (e) => {
        if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
          e.preventDefault();
          e.stopPropagation();
          ta.focus();
          ta.select();
        }
      }, true);
      p.tabIndex = -1;
      document.body.appendChild(p);
      ta.focus();
    }
    return p.querySelector('textarea');
  }

  async function diagnose() {
    if (busy) return;
    if (!alive()) return staleScript();
    busy = true;
    diagAbort = false;
    renderLauncher();
    const out = diagPanel();
    const log = (line) => {
      out.value += `${line}\n`;
      out.scrollTop = out.scrollHeight;
    };
    try {
      await diagnoseInner(log);
    } catch (e) {
      log(`Diagnostic stopped: ${e && e.message}`);
    } finally {
      busy = false;
      renderLauncher();
      kickChecks(3000);
    }
  }

  async function diagnoseInner(log) {
    await stopChecks();
    const today = localDay();
    const { statuses = {} } = await get(['statuses']);
    lastStatuses = statuses;
    log(`ReviewNudge ${(api.runtime.getManifest && api.runtime.getManifest().version) || ''} · ${new Date().toISOString().slice(0, 16)} · ${(navigator.userAgent.match(/(Safari|Firefox|Chrome)\/[\d.]+/g) || []).join(' ')}`);
    // Returns: read both lists fresh, exactly as a run does (read-only).
    log('Reading Manage Returns…');
    checkingReturns = true;
    renderLauncher();
    let ret;
    try {
      ret = await readReturnsList();
    } finally {
      checkingReturns = false;
      renderLauncher();
    }
    if (diagAbort) return;
    const sf = new Set(ret.ok ? ret.sfIds || [] : ret.ids || []);
    const fbaIds = new Set(ret.fbaIds || []);
    await rememberReturns(ret);
    if (ret.blocked) {
      log(`Diagnostic incomplete. Manage Returns: stopped, ${ret.why}. A run would stop here too.`);
      return;
    }
    if (!ret.ok) log(`Manage Returns: couldn't be read in full (${ret.why})${sf.size ? `; ${sf.size} returns were read` : ''}. A run still skips those and returns shown on the orders page, and says so in its summary.`);
    else {
      log(`Manage Returns (seller-fulfilled): read via ${ret.via} · ${sf.size} order${sf.size === 1 ? '' : 's'} with a return (last 90 days, any status)`);
      const f = ret.fbaInfo || {};
      log(
        f.ok
          ? `Manage FBA returns: read · ${fbaIds.size} order${fbaIds.size === 1 ? '' : 's'} · filtered by ${f.filter} · range: ${f.range}`
          : f.missing
            ? 'Manage FBA returns: no FBA returns page on this account (fine if you don\'t use FBA)'
            : `Manage FBA returns: couldn't be read (${f.why || 'unknown'}). A run says so in its summary.${f.snippet ? `\n  The page shows: ${clip(f.snippet, 300)}` : ''}`
      );
    }
    // The order list is taken now, after the page has settled (it may still have been loading).
    await scan();
    const ids = pageIds().slice(0, DIAG_MAX);
    const onPage = ids.filter((id) => sf.has(id) || fbaIds.has(id) || rowReturn(id));
    log(`Orders on this page with a return or refund: ${onPage.length}\n`);

    log(`Orders on page: ${ids.length}. Asking Amazon about each.\n`);
    log('order · label shown · saved · Amazon says · return found on');
    let match = 0;
    let mismatch = 0;
    let unread = 0;
    for (const id of ids) {
      if (diagAbort) return;
      const b = buttons.get(id);
      const v = viewOf(statuses[id], b, today);
      const rec = statuses[id];
      const r = await checkOne(id);
      // Fresh answers also refresh ReviewNudge's own labels (never a finished order's).
      if (r.answer) await send({ type: 'checked', orderId: id, answer: r.answer, detail: r.detail, orderDate: b.dataset.nudgeDate || null, closesOn: closesOn(b) || null });
      const amazon = r.signedOut ? 'sign-in needed' : r.answer === 'already' ? 'already requested' : r.answer === 'eligible' ? 'can be requested' : r.answer === 'notEligible' ? `not now (${r.detail})` : 'no readable answer';
      // Does the label agree with Amazon?
      const row = rowReturn(id);
      const where = [sf.has(id) && 'Manage Returns', fbaIds.has(id) && 'FBA returns', row && `orders list ("${row.phrase}")`].filter(Boolean).join(' + ') || '–';
      const hasReturn = where !== '–';
      let ok = null;
      if (hasReturn && v.batch) ok = false; // a return, but it would be sent
      else if (r.answer === 'already') ok = /Already|Sent|Returned|Refunded|Past|Needs a look/.test(v.label);
      else if (r.answer === 'eligible') ok = v.batch || /Returned|Refunded/.test(v.label);
      else if (r.answer === 'notEligible') ok = !v.batch;
      if (ok === true) match++;
      else if (ok === false) mismatch++;
      else unread++;
      log(`${ok === false ? '⚠ ' : ''}${id} · ${v.label} · ${rec ? `${rec.status} ${rec.checkedDay || ''}`.trim() : 'none'} · ${amazon} · ${where}`);
      if (r.signedOut) break;
      await sleep(rand(CHECK_GAP_MS[0], CHECK_GAP_MS[1]));
    }
    await repaintAll();
    log(`\nLabels that agree with Amazon: ${match} · disagree (⚠): ${mismatch} · no answer: ${unread}`);
    const incomplete = !ret.ok || ret.fba === 'failed' || unread > 0 || match + mismatch < ids.length || !ids.length;
    if (incomplete) log('Diagnostic incomplete. Some orders or returns could not be verified.');
    if (mismatch) log("⚠ = the label disagreed with Amazon. Unfinished orders' labels were just updated from Amazon's answers; a ⚠ on Sent, Already requested or Returned is worth checking in Seller Central.");
    else if (!incomplete) log('All labels agree with Amazon.');
    log('Use Copy (top right) to share this text. It is not saved anywhere.');
  }

  // ---------- start ----------
  async function init() {
    // The background-tab fallback checks with the original orders tab
    // immediately before it commits to pressing Yes.
    api.runtime.onMessage.addListener((msg, sender, respond) => {
      if (msg?.type !== 'confirmOrderContext') return false;
      respond(sendingOrder?.id === msg.orderId && sendingOrder.marketplaceId === msg.marketplaceId && stillOnOrder(sendingOrder));
      return false;
    });
    const stored = await get(['settings', 'statuses']);
    const saved = stored.settings || {};
    // Older versions had user settings; v0.5 has none (everything is automatic).
    // A fallback lasts for the day it was needed; each new day starts with the quick send again.
    const keep = saved.v === 5 && saved.switchedDay === localDay();
    settings = {
      method: keep && saved.method === 'page' ? 'page' : 'fast',
      frameBlocked: keep && !!saved.frameBlocked,
      switchedDay: keep ? saved.switchedDay : '',
      v: 5,
    };
    lastStatuses = stored.statuses || {};
    // A job this tab was running before a reload can't finish anymore: let the
    // background close it (and flag the order if its request had already gone out).
    await send({ type: 'pageLoaded' });
    await scan();

    // A new day: yesterday's answers are only a fallback now, and the quick send gets another chance.
    let day = localDay();
    setInterval(() => {
      if (localDay() === day) return;
      day = localDay();
      if (settings.switchedDay !== day) settings = { method: 'fast', frameBlocked: false, switchedDay: '', v: 5 };
      fastFailures = 0;
      checkPausedUntil = 0;
      unclearStreak = 0;
      repaintAll().catch(() => {});
      kickChecks();
    }, 60000);

    let pending = null;
    const schedule = () => {
      clearTimeout(pending);
      pending = setTimeout(scan, 500);
    };
    const ours = (node) => node.nodeType === 1 && !!node.closest(OUR_UI);
    new MutationObserver((records) => {
      if (records.every((r) => ours(r.target))) return; // our own updates
      schedule();
    }).observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('popstate', schedule);
    window.addEventListener('hashchange', schedule);
    setInterval(scan, RESCAN_MS); // catches changes inside Amazon's shadow DOM

    // Close the popup when clicking elsewhere or pressing Escape.
    document.addEventListener(
      'mousedown',
      (e) => {
        const path = e.composedPath ? e.composedPath() : [e.target];
        if (pop && !pop.hidden && !path.includes(pop) && !path.some((n) => n && n.dataset && n.dataset.nudgeId)) closePop();
      },
      true
    );
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closePop();
    });
    window.addEventListener('resize', closePop);
    window.addEventListener('scroll', positionPop, true);

    let repaintPending = null;
    api.storage.onChanged.addListener((changes, area) => {
      if (area && area !== 'local') return;
      if (changes.settings && changes.settings.newValue && changes.settings.newValue.v === 5) {
        settings = { ...settings, ...changes.settings.newValue };
      }
      clearTimeout(repaintPending);
      repaintPending = setTimeout(repaintAll, 150);
    });
  }

  init();
})();
