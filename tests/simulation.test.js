// End-to-end simulation: fake Safari (tabs, storage, messaging, background
// restarts) + fake Seller Central (orders list, order pages, review page).
// Counts every press of Amazon's "Yes" so we can prove what was sent.
const fs = require('fs');
const vm = require('vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const path = require('path');
const EXT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(`${EXT}/${f}`, 'utf8');
function speed(src, pairs) {
  for (const [a, b] of pairs) {
    if (!src.includes(a)) throw new Error(`test setup: "${a}" not found`);
    src = src.split(a).join(b);
  }
  return src;
}
const WORKER = speed(read('content/amazon-pages.js'), [
  ['POLL_MS = 400', 'POLL_MS = 15'],
  ['BUTTON_WAIT_MS = 10000', 'BUTTON_WAIT_MS = 500'],
  ['STAGE_TIMEOUT_MS = 30000', 'STAGE_TIMEOUT_MS = 1200'],
  ['SETTLE_MS = 3000', 'SETTLE_MS = 150'],
  ['STEP_DELAY_MIN_MS = 1500', 'STEP_DELAY_MIN_MS = 15'],
  ['STEP_DELAY_MAX_MS = 3000', 'STEP_DELAY_MAX_MS = 30'],
  ['HELLO_RETRY_MS = 500', 'HELLO_RETRY_MS = 25'],
  ['RETURNS_LOAD_MS = 25000', 'RETURNS_LOAD_MS = 1000'],
  ['RETURNS_SETTLE_MS = 1500', 'RETURNS_SETTLE_MS = 60'],
  ['RETURNS_PAGE_MS = 15000', 'RETURNS_PAGE_MS = 600'],
  ['location.assign(url)', 'window.__nav(url)'],
]);
const ORDERS = speed(read('content/orders-page.js'), [
  ['  init();', '  window.__ordersReady = init();'],
  ['GAP_MIN_MS = 3000', 'GAP_MIN_MS = 20'],
  ['GAP_MAX_MS = 6000', 'GAP_MAX_MS = 40'],
  ['RESULT_TIMEOUT_MS = 60000', 'RESULT_TIMEOUT_MS = 5000'],
  ['RESCAN_MS = 3000', 'RESCAN_MS = 150'],
  ['setInterval(check, 2000)', 'setInterval(check, 100)'],
  ['const frameLoader = realFrameLoader;', 'const frameLoader = (f, u) => window.__nudgeFrameLoader(f, u);'],
  ['FRAME_LOAD_TIMEOUT_MS = 25000', 'FRAME_LOAD_TIMEOUT_MS = 1000'],
]);
const BG = speed(read('background.js'), [['STALE_JOB_MS = 4 * 60 * 1000', 'STALE_JOB_MS = 7000']]);

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const pad = (n) => String(n).padStart(2, '0');
const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
};
const us = (d) => `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDate = (d) => `${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
const MP = 'ATVPDKIKX0DER';

let unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(String((e && e.stack) || e)));

// ---------------- fake Seller Central ----------------
// Delivery status shown in a row: explicit, or "Delivered to buyer" once the deliver-by date has passed.
function deliveryBadge(o) {
  if (o.status === 'inTransit') return '<span class="badge">In transit</span>';
  if (o.status === 'delivered' || (o.status === undefined && o.age - (o.transit ?? 4) >= 0)) return '<span class="badge">Delivered to buyer</span>';
  return '';
}
class Site {
  constructor(orders, layout = 'table') {
    this.orders = orders; // id -> scenario
    this.layout = layout;
    this.returns = []; // order ids listed on Manage Returns
    this.returnsLayout = 'new'; // 'new' | 'newBroken' (falls back to classic) | 'login'
    this.classicNext = true; // classic "Next" button works
    this.classicSizes = true; // classic has the 10/25/50 per-page menu
  }
  newReturns() {
    if (this.returnsLayout === 'captcha') return { html: '<p>Enter the characters you see below</p>' };
    if (this.returnsLayout === 'login') return { html: '<h1>Sign in</h1><input type="password">' };
    if (this.returnsLayout !== 'new') return { html: '<h1>Something went wrong</h1>' };
    const rows = this.returns.map((id) => `<tr><td>US</td><td><a href="#">${id}</a><br>Pat</td><td><span>Pending refund</span></td></tr>`).join('');
    const fbaLink = this.fbaVia === 'link' ? '<a href="/manage/returns/afn">View FBA Returns</a>'
      : this.fbaVia === 'manage' ? '<a href="/manage/returns/afn">Manage FBA returns</a>' : '';
    const fbaMenu = this.fbaVia === 'menu' ? '<button id="ful">Seller fulfilled</button><div id="fulmenu" hidden><button id="afn">Fulfilled by Amazon</button></div>' : '';
    return {
      html: `${fbaMenu}<h1>Manage returns <span>(${this.returns.length})</span></h1>${fbaLink}<table>${rows}</table>`,
      script: (w) => {
        const b = w.document.getElementById('ful');
        if (!b) return;
        b.addEventListener('click', () => (w.document.getElementById('fulmenu').hidden = false));
        w.document.getElementById('afn').addEventListener('click', () => w.__nav('/manage/returns/afn'));
      },
    };
  }
  fbaPage() {
    const site = this;
    return {
      html: '<nav>Orders › Manage returns › Manage FBA returns</nav><h1>FBA Returns</h1><div id="fba"></div>',
      script: (w, env) => {
        let days = 30;
        let byAuth = false;
        const draw = () => {
          // Refund-date filter hides returns not refunded yet; authorized-date filter shows them.
          const list = (site.fbaReturns || []).filter((r) => r.days <= days && (byAuth || r.refunded !== false));
          const auth = site.fbaAuthFilter ? `<select id="basis"><option value="ref">Customer refunded date</option><option value="auth" ${byAuth ? 'selected' : ''}>Return authorized date</option></select>` : '';
          w.document.getElementById('fba').innerHTML =
            `<div>${auth}<label><input type="radio" name="d" ${days === 30 ? 'checked' : ''}>Last 30 days</label><label id="d90"><input type="radio" name="d" ${days === 90 ? 'checked' : ''}>Last 90 days</label><label id="d365"><input type="radio" name="d" ${days === 365 ? 'checked' : ''}>Last year</label></div>` +
            (site.fbaEmptyText && !list.length ? `<div>${site.fbaEmptyText}</div>` : `<span>${list.length} items</span>`) + `<table><tr><th>Order ID</th><th>Customer refunded date</th><th>Disposition</th></tr>` +
            list.map((r) => `<tr><td><a href="#">${r.id}</a></td><td>${r.days} days ago</td><td>SELLABLE</td></tr>`).join('') + '</table>';
          w.document.querySelector('#d90 input').addEventListener('click', () => { days = 90; setTimeout(draw, 20); });
          w.document.querySelector('#d365 input').addEventListener('click', () => { days = 365; env.fbaWide = true; setTimeout(draw, 20); });
          const basis = w.document.getElementById('basis');
          if (basis) basis.addEventListener('change', () => { byAuth = basis.value === 'auth'; env.fbaAuth = byAuth; setTimeout(draw, 20); });
        };
        draw();
      },
    };
  }
  classicReturns() {
    if (this.returnsLayout === 'down') return { html: '<h1>Something went wrong</h1>' };
    if (this.returnsLayout === 'captcha') return { html: '<p>Enter the characters you see below</p>' };
    if (this.returnsLayout === 'login') return { html: '<h1>Sign in</h1><input type="password">' };
    const site = this;
    return {
      html: '<h1>Manage Seller Fulfilled Returns</h1><div id="list"></div>',
      script: (w, env) => {
        let page = 0;
        let size = 10;
        const draw = () => {
          const all = site.returns;
          const rows = all.slice(page * size, page * size + size).map((id) => `<div class="row"><b>Order ID:</b> <a href="#">${id}</a> <span>Auto-authorized</span></div>`).join('');
          const last = (page + 1) * size >= all.length;
          const sizes = site.classicSizes ? '<select id="size"><option>10</option><option>25</option><option>50</option></select>' : '';
          w.document.getElementById('list').innerHTML = `<div>Total Returns: ${all.length}</div>${rows}<div>Showing Returns: ${page * size + 1}-${Math.min(all.length, (page + 1) * size)}</div><button id="prev">Prev</button><button id="next" ${last ? 'disabled' : ''}>Next</button>${sizes}`;
          const sel = w.document.getElementById('size');
          if (sel) {
            sel.value = String(size);
            sel.addEventListener('change', () => { size = parseInt(sel.value, 10); page = 0; env.sizeChanged = size; setTimeout(draw, 20); });
          }
          w.document.getElementById('next').addEventListener('click', () => {
            if (!site.classicNext) return;
            page++;
            env.returnPages = (env.returnPages || 0) + 1;
            setTimeout(draw, 20);
          });
        };
        setTimeout(draw, 20);
      },
    };
  }
  render(url) {
    const u = new URL(url);
    if (u.pathname.startsWith('/orders-v3/order/')) return this.orderPage(u.pathname.split('/').pop());
    if (u.pathname === '/messaging/reviews') return this.reviewPage(u.searchParams.get('orderId'));
    if (u.pathname === '/messaging/reviews/done')
      return { html: '<p>A review will be requested for this order. (Note: We will suppress this request if a review has already been requested for this order)</p>' };
    if (u.pathname === '/returns/region-menu') {
      this.menuHit = true;
      return { html: `<h1>Manage returns <span>(${this.returns.length})</span></h1><table>${this.returns.map((i) => `<tr><td><a href="#">${i}</a></td></tr>`).join('')}</table>` };
    }
    if (u.pathname === '/manage/returns/afn') return this.fbaPage();
    if (u.pathname.startsWith('/manage/returns')) return this.newReturns();
    if (u.pathname.startsWith('/gp/returns/list')) return this.classicReturns();
    if (u.pathname.startsWith('/orders-v3')) return this.listPage();
    return { html: '<h1>Not found</h1>' };
  }
  listRows(ids) {
    return ids
        .map((id) => {
          const o = this.orders[id];
          return `<tr><td>${us(daysAgo(o.age))}<br>3:14 PM PDT</td>
            <td>${this.layout === 'tdtext' ? id : `<a href="/orders-v3/order/${id}">${id}</a>`}</td><td><div>Buyer name: Pat</div><div>Sales channel: ${o.channel || 'Amazon.com'}</div><a href="#">Some product that was returned to us? no</a></td><td>${o.rowText || ''}</td>
            <td>Shipped<br>Ship by: ${us(daysAgo(o.age - 2))}${o.noDeliverBy ? '' : `<br>Deliver by date: ${longDate(daysAgo(o.age - (o.transit ?? 4)))} PDT`}</td>
            <td>${deliveryBadge(o)}</td></tr>`;
        })
        .join('');
  }
  listPage() {
    let ids = Object.keys(this.orders);
    if (this.pageSize) {
      // Newest first, a page at a time, Amazon-style pagination under the table.
      const site = this;
      const sorted = ids.sort((a, b) => this.orders[a].age - this.orders[b].age);
      const pageOf = (n) => sorted.slice(n * site.pageSize, (n + 1) * site.pageSize);
      return {
        html: `<h1>Manage Orders</h1><div class="bar" style="display:flex;gap:10px"><button>Set Table Preferences</button><button id="refresh">Refresh</button></div><div id="tbl"></div>`,
        script: (w, env) => {
          let n = 0;
          const draw = () => {
            const last = (n + 1) * site.pageSize >= sorted.length;
            w.document.getElementById('tbl').innerHTML = `<table><tr><th>Order date</th><th>Order details</th></tr>${site.listRows(pageOf(n))}</table><ul class="a-pagination"><li class="a-last${last ? ' a-disabled' : ''}"><a href="#">Next<span>→</span></a></li></ul>`;
            w.document.querySelector('.a-last a').addEventListener('click', (e) => {
              e.preventDefault();
              if (last) return;
              n++;
              env.listPages = (env.listPages || 0) + 1;
              setTimeout(draw, 30);
            });
          };
          draw();
        },
      };
    }
    if (this.layout === 'table' || this.layout === 'tdtext') {
      const rows = this.listRows(ids);
      const toolbar = `<div class="bar" style="display:flex;gap:10px"><button class="dark">Hide Filters</button><span>${ids.length} orders</span>
        <button>Set Table Preferences</button><button id="refresh">Refresh</button></div>`;
      const menu = this.menuReturns ? '<nav><a href="/returns/region-menu?mp=all">Manage Returns</a></nav>' : '';
      return { html: `${menu}<h1>Manage Orders</h1>${toolbar}<table><tr><th>Order date</th><th>Order details</th><th>Status</th></tr>${rows}</table>` };
    }
    // "New" layout: cards inside a shadow root, order IDs as plain text, clickable cards.
    return {
      html: '<h1>Orders</h1><order-list></order-list>',
      script: (w, env) => {
        const self = this;
        w.customElements.define(
          'order-list',
          class extends w.HTMLElement {
            connectedCallback() {
              const root = this.attachShadow({ mode: 'open' });
              for (const id of Object.keys(self.orders)) {
                const card = w.document.createElement('div');
                card.className = 'card';
                card.innerHTML = `<div class="top"><span>Order # ${id}</span></div><div>Purchased ${longDate(daysAgo(self.orders[id].age))}</div><div>Deliver by ${longDate(daysAgo(self.orders[id].age - 4))}</div>`;
                card.addEventListener('click', () => (env.cardClicks = (env.cardClicks || 0) + 1));
                root.appendChild(card);
              }
            }
          }
        );
      },
    };
  }
  orderPage(id) {
    const o = this.orders[id];
    if (!o) return { html: '<h1>Order not found</h1>' };
    const reviewUrl = `/messaging/reviews?orderId=${id}&marketplaceId=${MP}`;
    const req = {
      link: `<a href="${reviewUrl}"><kat-button label="Request a Review"></kat-button></a>`,
      js: '<kat-button id="rr" label="Request a Review"></kat-button>',
      newtab: '<kat-button id="rr" label="Request a Review"></kat-button>',
      modal: '<kat-button id="rr" label="Request a Review"></kat-button><div id="modal"></div>',
      none: '',
      disabled: '<kat-button label="Request a Review" disabled></kat-button>',
      hiddenLink: `<div hidden><a href="${reviewUrl}">Request a Review</a></div><kat-button label="More"></kat-button>`,
      late: '<div id="late"></div>',
    }[o.req || 'link'];
    return {
      html: `<h1>Order details</h1><div>Order ID: # ${id}</div><div>Purchase date: ${us(daysAgo(o.age))}</div>
        <div>Status: Shipped</div>${o.pageText || ''}
        <kat-button label="Refund order"></kat-button>${req}`,
      script: (w, env, tab) => {
        defineKat(w);
        const rr = w.document.getElementById('rr');
        if (rr && o.req === 'js') rr.addEventListener('click', () => w.__nav(reviewUrl));
        if (rr && o.req === 'newtab') rr.addEventListener('click', () => w.open(reviewUrl));
        if (rr && o.req === 'modal') {
          rr.addEventListener('click', () => {
            w.document.getElementById('modal').innerHTML = this.reviewPage(id).html;
            this.wireReview(w, env, id);
          });
        }
        if (o.req === 'late') {
          // The button and a refund badge render late, like a slow React page.
          setTimeout(() => {
            if (!w.document || !w.document.getElementById('late')) return; // page already gone
            w.document.getElementById('late').innerHTML = `${o.lateText || ''}<a href="${reviewUrl}"><kat-button label="Request a Review"></kat-button></a>`;
          }, 60);
        }
      },
    };
  }
  reviewPage(id) {
    const o = this.orders[id] || { amazon: 'blank' };
    const kind = o.amazon || 'eligible';
    const intro =
      "<h1>Request a Review</h1><p>We don't require you to request reviews because our systems already do that at no cost to you. However, if you prefer to request a review for this order, please use this feature instead of asking the customer via email or buyer-seller messaging.</p>";
    let html;
    if (kind === 'eligible' || kind === 'notEligible' || kind === 'already') {
      html = `${intro}<p>Are you sure you want to request a review for this order?</p><div id="yn"><kat-button id="yes" label="Yes"></kat-button><kat-button id="no" label="No"></kat-button></div>`;
    } else if (kind === 'eligibleSlow') {
      html = `${intro}<p>Orders outside the delivery window are not eligible.</p><div id="yn"></div>`;
    } else if (kind === 'alreadyNoYes') {
      html = `<h1>Request a Review</h1><kat-alert variant="warning" header="Not eligible at this time" description="You can't use this feature to request a review. You have already requested a review for this order."></kat-alert>`;
    } else if (kind === 'notEligibleNoYes') {
      html = `<h1>Request a Review</h1><kat-alert variant="warning" header="Not eligible at this time" description="You can't use this feature to request a review outside the 5-30 day range after the order delivery date."></kat-alert>`;
    } else {
      html = '<h1>Something went wrong</h1>';
    }
    return {
      html,
      script: (w, env) => {
        defineKat(w);
        this.wireReview(w, env, id);
      },
    };
  }
  wireReview(w, env, id) {
    const o = this.orders[id] || {};
    const hook = () => {
      const yes = w.document.getElementById('yes');
      if (!yes) return;
      yes.addEventListener('click', () => {
        env.yesClicks[id] = (env.yesClicks[id] || 0) + 1;
        const kind = o.amazon || 'eligible';
        if (kind === 'notEligible' || kind === 'already' || env.sends[id]) {
          const msg = kind === 'notEligible'
            ? '<kat-alert variant="warning" header="Not eligible at this time" description="You can\'t use this feature to request a review outside the 5-30 day range after the order delivery date."></kat-alert>'
            : '<p>You have already requested a review for this order.</p>';
          setTimeout(() => { if (w.document) w.document.body.innerHTML = msg; }, 40);
          return;
        }
        env.sends[id] = 1;
        const mode = o.result || 'spa';
        if (mode === 'spa') {
          setTimeout(() => {
            if (!w.document) return;
            w.document.body.innerHTML =
              '<kat-alert variant="success" description="A review will be requested for this order. (Note: We will suppress this request if a review has already been requested for this order)"></kat-alert>';
          }, 40);
        } else if (mode === 'page') {
          w.__nav('/messaging/reviews/done');
        } // 'none': nothing visible happens
      });
    };
    if (o.amazon === 'eligibleSlow') {
      setTimeout(() => {
        w.document.getElementById('yn').innerHTML = '<kat-button id="yes" label="Yes"></kat-button><kat-button id="no" label="No"></kat-button>';
        hook();
      }, 60);
    } else hook();
    if (env.onReviewPage) env.onReviewPage(id, w);
  }
}

function defineKat(w) {
  if (w.customElements.get('kat-button')) return;
  w.customElements.define(
    'kat-button',
    class extends w.HTMLElement {
      connectedCallback() {
        if (this.shadowRoot) return;
        const s = this.attachShadow({ mode: 'open' });
        const b = w.document.createElement('button');
        b.textContent = this.getAttribute('label');
        if (this.hasAttribute('disabled')) b.disabled = true;
        s.appendChild(b);
      }
    }
  );
}

// ---------------- fake Safari ----------------
class Env {
  constructor(site, { store } = {}) {
    this.site = site;
    this.store = store || {};
    this.tabs = new Map();
    this.nextId = 1;
    this.listeners = new Set();
    this.sends = {};
    this.yesClicks = {};
    this.visits = {}; // orderId -> order-page loads
    this.errors = [];
    this.startBackground();
  }
  storageApi(owner) {
    const env = this;
    const dead = () => owner && owner.closed;
    const never = () => new Promise(() => {});
    return {
      local: {
        async get(keys) {
          if (dead()) return never();
          await tick();
          const ks = keys == null ? Object.keys(env.store) : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
          const out = {};
          for (const k of ks) if (k in env.store) out[k] = clone(env.store[k]);
          return out;
        },
        async set(obj) {
          if (dead()) return never();
          await tick();
          const ch = {};
          for (const [k, v] of Object.entries(obj)) {
            ch[k] = { oldValue: clone(env.store[k]), newValue: clone(v) };
            env.store[k] = clone(v);
          }
          env.emit(ch);
        },
        async remove(keys) {
          if (dead()) return never();
          await tick();
          const ch = {};
          for (const k of typeof keys === 'string' ? [keys] : keys) {
            if (k in env.store) {
              ch[k] = { oldValue: env.store[k] };
              delete env.store[k];
            }
          }
          if (Object.keys(ch).length) env.emit(ch);
        },
      },
      onChanged: {
        addListener: (fn) => env.listeners.add({ fn, owner }),
        removeListener: (fn) => {
          for (const l of env.listeners) if (l.fn === fn) env.listeners.delete(l);
        },
      },
    };
  }
  emit(ch) {
    for (const l of [...this.listeners]) {
      if (l.owner && l.owner.closed) {
        this.listeners.delete(l);
        continue;
      }
      setTimeout(() => l.fn(clone(ch), 'local'), 0);
    }
  }
  startBackground() {
    this.bgMsg = [];
    this.bgRemoved = [];
    const env = this;
    const api = {
      runtime: { onMessage: { addListener: (fn) => env.bgMsg.push(fn) } },
      tabs: {
        create: async ({ url, active }) => {
          env.createdActive = (env.createdActive || []).concat(!!active);
          env.bgTabs = (env.bgTabs || 0) + 1;
          return env.createTab(url);
        },
        sendMessage: async (id, msg) => {
          const listener = env.tabs.get(id)?.win?.__message;
          if (!listener) throw new Error('No receiving tab');
          let result;
          listener(clone(msg), {}, (reply) => { result = reply; });
          return result;
        },
        update: async (id, props) => {
          env.activated = (env.activated || []).concat(id);
          return { id };
        },
        remove: async (id) => env.removeTab(id),
        onRemoved: { addListener: (fn) => env.bgRemoved.push(fn) },
      },
      storage: this.storageApi(null),
      action: { onClicked: { addListener() {} } },
    };
    vm.runInContext(BG, vm.createContext({ browser: api, console, setTimeout, clearTimeout, URL }));
  }
  async toBackground(msg, tab, owner) {
    if (owner.closed) return new Promise(() => {}); // an unloading page can't talk
    await tick();
    const sender = { tab: { id: tab.id, url: tab.url }, url: tab.url };
    // Chrome's rules (the strictest): only sendResponse counts, and only when
    // the listener returns true. A returned Promise is ignored.
    for (const fn of this.bgMsg) {
      let respond;
      const answered = new Promise((r) => (respond = r));
      const r = fn(clone(msg), sender, (v) => respond(v));
      if (r === true) return clone(await answered);
    }
    throw new Error('Receiving end does not exist.');
  }
  createTab(url) {
    const id = this.nextId++;
    const tab = { id, url: null, win: null, owner: null, closed: false };
    this.tabs.set(id, tab);
    setTimeout(() => this.load(tab, url), 8);
    return { id };
  }
  removeTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) throw new Error(`No tab with id ${id}`);
    this.tabs.delete(id);
    this.unload(tab);
    tab.closed = true;
    for (const fn of this.bgRemoved) fn(id, {});
  }
  unload(tab) {
    if (!tab.win) return;
    tab.owner.closed = true;
    const w = tab.win;
    tab.win = null;
    try {
      w.close();
    } catch (e) {
      /* ignore */
    }
  }
  load(tab, url) {
    if (tab.closed) return;
    this.unload(tab);
    tab.url = url;
    const m = url.match(/\/orders-v3\/order\/(\d{3}-\d{7}-\d{7})/);
    if (m) this.visits[m[1]] = (this.visits[m[1]] || 0) + 1;
    const page = this.site.render(url);
    const vc = new VirtualConsole();
    vc.on('jsdomError', (e) => this.errors.push(`jsdom: ${e.message}`));
    const dom = new JSDOM(`<!doctype html><html><head></head><body>${page.html}</body></html>`, {
      url,
      runScripts: 'outside-only',
      pretendToBeVisual: true,
      virtualConsole: vc,
    });
    const w = dom.window;
    w.Element.prototype.getClientRects = function () {
      return this.closest('[hidden]') ? [] : [1];
    };
    Object.defineProperty(w.HTMLElement.prototype, 'innerText', {
      get() {
        return this.textContent;
      },
    });
    const owner = { closed: false };
    tab.owner = owner;
    tab.win = w;
    w.confirm = () => this.confirmAnswer !== false;
    w.__nav = (u) => {
      owner.closed = true; // this page is going away now
      const next = new URL(u, url).href;
      setTimeout(() => this.load(tab, next), 8);
    };
    w.open = (u) => {
      this.createTab(new URL(u, url).href);
      return null;
    };
    w.browser = { runtime: { id: 'review-nudge-test', sendMessage: (msg) => this.toBackground(msg, tab, owner) }, storage: this.storageApi(owner) };
    w.browser.runtime.onMessage = { addListener: (listener) => { w.__message = listener; } };
    w.__nudgeFrameLoader = (frame, u) => this.frameLoad(frame, u, tab);
    w.fetch = (u, opts) => this.api(new URL(u, url).href, opts || {});
    if (page.script) page.script(w, this, tab);
    if (url.startsWith('https://sellercentral.amazon.com/')) {
      w.eval(WORKER);
      w.eval(this.site.checkPause ? speed(ORDERS, [['CHECK_PAUSE_MS = 10 * 60 * 1000', `CHECK_PAUSE_MS = ${this.site.checkPause}`]]) : ORDERS);
    }
  }
  // Amazon's internal endpoint behind the Yes button.
  async api(url, opts) {
    await sleep(5);
    const m = url.match(/\/messaging\/api\/solicitations\/(\d{3}-\d{7}-\d{7})\/productReviewAndSellerFeedback\?marketplaceId=([A-Z0-9]+)/);
    const json = (status, body) => ({ type: 'basic', status, json: async () => body });
    if (m && opts.method === 'GET') {
      // Read-only lookup. site.getMode: 'none' (no JSON, like an unknown endpoint) or 'json'.
      this.gets = this.gets || {};
      this.gets[m[1]] = (this.gets[m[1]] || 0) + 1;
      const o = this.site.orders[m[1]] || {};
      if (this.site.getMode !== 'json') return { type: 'basic', status: 404, json: async () => { throw new Error('html'); } };
      const kind = o.amazon || 'eligible';
      if (this.sends[m[1]] || kind === 'already' || kind === 'alreadyNoYes') return json(200, { isSuccess: false, ineligibleReason: 'REVIEW_REQUEST_ALREADY_SENT' });
      if (kind === 'eligible' || kind === 'eligibleSlow') return json(200, { isSuccess: true });
      return json(200, { isSuccess: false, ineligibleReason: 'REVIEW_REQUEST_OUTSIDE_TIME_WINDOW' });
    }
    if (!m || opts.method !== 'POST') return { type: 'basic', status: 404, json: async () => { throw new Error('html'); } };
    const id = m[1];
    this.posts = this.posts || {};
    this.posts[id] = (this.posts[id] || 0) + 1;
    this.lastMarketplace = m[2];
    const o = this.site.orders[id] || {};
    if (o.apiDelay) await sleep(o.apiDelay);
    if (o.api === '403' || this.site.apiDown) return { type: 'basic', status: 403, json: async () => { throw new Error('html'); } };
    if (o.api === 'redirect') return { type: 'opaqueredirect', status: 0, json: async () => { throw new Error('none'); } };
    if (o.api === 'throw') throw new TypeError('Load failed');
    const kind = o.amazon || 'eligible';
    if (o.reason) return json(200, { isSuccess: false, ineligibleReason: o.reason });
    if (this.sends[id] || kind === 'already' || kind === 'alreadyNoYes') return json(200, { isSuccess: false, ineligibleReason: 'REVIEW_REQUEST_ALREADY_SENT' });
    if (kind === 'notEligible' || kind === 'notEligibleNoYes') return json(200, { isSuccess: false, ineligibleReason: 'REVIEW_REQUEST_OUTSIDE_TIME_WINDOW' });
    if (kind === 'blank') return { type: 'basic', status: 500, json: async () => { throw new Error('html'); } };
    this.sends[id] = 1;
    return json(200, { isSuccess: true });
  }
  // Invisible frame: serve the fake site into a jsdom iframe (same origin).
  async frameLoad(frame, url, tab) {
    await sleep(8);
    if (this.site.frameBlocked) return 'blocked';
    this.fillFrame(frame, url);
    return 'continue';
  }
  fillFrame(frame, url) {
    const fw = frame.contentWindow;
    const fd = frame.contentDocument;
    if (!fw || !fd) return;
    if (!fw.__stubbed) {
      fw.__stubbed = true;
      fw.Element.prototype.getClientRects = function () {
        return this.closest('[hidden]') ? [] : [1];
      };
      Object.defineProperty(fw.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
      fw.open = () => null; // sandbox: no popups
    }
    const m = url.match(/\/orders-v3\/order\/(\d{3}-\d{7}-\d{7})/);
    if (m) this.visits[m[1]] = (this.visits[m[1]] || 0) + 1;
    if (m && this.onOrderPage) this.onOrderPage(m[1]);
    this.frameLoads = (this.frameLoads || 0) + 1;
    let page = this.site.render(url);
    if (this.site.frameBrokenReview && /\/messaging\/reviews/.test(url)) page = { html: '<h1>Something went wrong</h1>' };
    fd.body.innerHTML = page.html;
    fw.__nav = (u) => setTimeout(() => this.fillFrame(frame, new URL(u, url).href), 8);
    if (page.script) page.script(fw, this, { id: 'frame' });
  }
  openList() {
    const { id } = this.createTab('https://sellercentral.amazon.com/orders-v3/mfn/shipped');
    return id;
  }
  win(id) {
    return this.tabs.get(id).win;
  }
}

// ---------------- test helpers ----------------
async function waitFor(cond, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await cond();
    if (v) return v;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${what}`);
}
function deepQuery(w, sel) {
  const stack = [w.document];
  const out = [];
  while (stack.length) {
    const r = stack.pop();
    out.push(...r.querySelectorAll(sel));
    for (const e of r.querySelectorAll('*')) if (e.shadowRoot) stack.push(e.shadowRoot);
  }
  return out;
}
const btnOf = (w, id) => deepQuery(w, `[data-nudge-id="${id}"]`)[0] || null;
const label = (w, id) => ((btnOf(w, id) || {}).textContent || '').replace(/\u00a0/g, ' ');
const countPills = (w) => deepQuery(w, '[data-nudge-id]').length;
const launcherOf = (w) => w.document.getElementById('nudge-launcher');
const launcherText = (w) => (launcherOf(w) ? launcherOf(w).querySelector('[data-label]').textContent : '');
const idle = (w) => launcherText(w) === 'Request Reviews';
const statusText = (w) => ((launcherOf(w) && launcherOf(w).dataset.status) || '').replace(/\u00a0/g, ' ');
async function ready(env, tabId, n) {
  await waitFor(() => env.win(tabId) && env.win(tabId).document.body, 3000, 'page');
  const w = env.win(tabId);
  if (n) await waitFor(() => countPills(w) >= n && launcherOf(w), 3000, `${n} pills`);
  return w;
}
async function sendAll(w) {
  launcherOf(w).click();
  await waitFor(() => !idle(w), 2000, 'batch start').catch(() => {});
  // The toolbar can briefly be idle with an intermediate status during the final repaint.
  return waitFor(() => idle(w) && toastOf(w) && !toastOf(w).hidden && statusText(w), 30000, 'batch end');
}
async function stopBackground() {}
async function tap(env, w, id) {
  const before = env.store.statuses && env.store.statuses[id] ? env.store.statuses[id].checkedAt : 0;
  btnOf(w, id).click();
  await waitFor(
    () => env.store.statuses && env.store.statuses[id] && env.store.statuses[id].checkedAt > before && !env.store.currentJob && idle(w) && label(w, id) !== 'Sending…',
    15000,
    `result for ${id}`
  );
  await sleep(60);
}
const st = (env, id) => (env.store.statuses || {})[id] || {};
const openTabs = (env) => [...env.tabs.keys()];
const popOf = (w) => w.document.getElementById('nudge-pop');
const popVisible = (w) => popOf(w) && !popOf(w).hidden;
const popTitle = (w) => (popVisible(w) ? popOf(w).querySelector('.nudge-pop-title').textContent : '');
const toastOf = (w) => w.document.getElementById('nudge-toast');
const toastLines = (w) => (toastOf(w) && !toastOf(w).hidden ? [...toastOf(w).querySelectorAll('.nudge-toast-line')].map((l) => l.textContent.replace(/\u00a0/g, ' ')) : []);
const toastText = (w) => toastLines(w).join(' ');
const frames = (w) => w.document.querySelectorAll('iframe[data-nudge-ui]').length;

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  ${extra}` : ''}`);
}
const id = (n) => `111-0000000-${String(n).padStart(7, '0')}`;
const S4 = (extra = {}) => ({ settings: { v: 5, method: 'fast', ...extra } });
const shortD = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };

async function main() {
  // B1: one tap, quick send
  {
    const env = new Env(new Site({ [id(1)]: { age: 12, amazon: 'eligible' }, [id(2)]: { age: 3, amazon: 'eligible' } }), { store: S4() });
    const tab = env.openList();
    const w = await ready(env, tab, 2);
    check('B1 one "Request Reviews" button right after Refresh (no menu)', launcherOf(w).previousElementSibling.id === 'refresh' && !w.document.getElementById('nudge-more') && !w.document.getElementById('nudge-panel'));
    check('B1 order 3 days old shows when it opens (deliver-by + 5 days)', label(w, id(2)) === `Opens ~${shortD(6)}`, label(w, id(2)));
    const line = btnOf(w, id(1)).parentElement;
    check('B1 pill on its own line under the order number', line.hasAttribute('data-nudge-ui') && line.previousElementSibling.tagName === 'A');
    const t0 = Date.now();
    await tap(env, w, id(1));
    const took = Date.now() - t0;
    check('B1 one tap sends via quick send (1 request, no Yes page)', st(env, id(1)).status === 'sent' && env.posts[id(1)] === 1 && !env.yesClicks[id(1)], JSON.stringify(st(env, id(1))));
    check('B1 no order page opened (returns come from Manage Returns); no tabs or frames left', !env.visits[id(1)] && frames(w) === 0 && !env.bgTabs && openTabs(env).length === 1);
    check('B1 correct marketplace (Amazon.com)', env.lastMarketplace === 'ATVPDKIKX0DER');
    check('B1 green "Sent ✓" + notice', label(w, id(1)) === 'Sent ✓' && toastText(w) === 'Review requested' && toastOf(w).querySelector('.nudge-toast-icon').textContent === '✓', `${label(w, id(1))} / ${toastText(w)}`);
    check('B1 fast (well under a second in simulation)', took < 1500, `${took}ms`);
    btnOf(w, id(1)).click();
    await sleep(60);
    check('B1 tapping a sent order only explains it', popTitle(w) === '✓ Review requested' && env.posts[id(1)] === 1);
  }

  // B2: old settings (return check off, other methods) are ignored: the check always runs
  {
    const env = new Env(new Site({ [id(3)]: { age: 12, amazon: 'eligible' } }), { store: { settings: { v: 4, checkReturns: false, method: 'visibleTab' } } });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(3));
    check('B2 old settings ignored; quick send used', st(env, id(3)).status === 'sent' && env.posts[id(3)] === 1 && !env.bgTabs);
  }

  // B3: refund shown in the orders list itself → marked immediately, can't be sent
  {
    const env = new Env(new Site({ [id(4)]: { age: 12, amazon: 'eligible', rowText: '<span class="badge">Refunded</span>' }, [id(5)]: { age: 12, amazon: 'eligible' } }), { store: S4() });
    const w = await ready(env, env.openList(), 2);
    await waitFor(() => label(w, id(4)) === '↩ Refunded · skipped', 3000, 'refund pill').catch(() => {});
    check('B3 "Refunded" in the list → "↩ Refunded · skipped" before any tap', label(w, id(4)) === '↩ Refunded · skipped' && /dashed/.test(btnOf(w, id(4)).style.border), `${label(w, id(4))} ${btnOf(w, id(4)).style.border}`);
    check('B3 product link text "returned to us" is ignored', label(w, id(5)) === 'Request review');
    btnOf(w, id(4)).click();
    await sleep(80);
    check('B3 tapping it only explains; nothing sent', popTitle(w) === 'Refunded – skipped' && !(env.posts || {})[id(4)], popTitle(w));
  }

  // B3c: the Canceled tab shows no ReviewNudge UI at all
  {
    const env = new Env(new Site({ [id(42)]: { age: 12, amazon: 'eligible' } }), { store: S4() });
    const w = await ready(env, env.openList(), 1);
    const tab = w.document.createElement('div');
    tab.innerHTML = '<div role="tab" aria-selected="false">All</div><div role="tab" aria-selected="true">Canceled (3)</div>';
    w.document.body.appendChild(tab);
    await waitFor(() => !w.document.querySelector('#nudge-launcher'), 6000, 'ui removed').catch(() => {});
    check('B3c Canceled tab selected → no button, no labels', !w.document.querySelector('#nudge-launcher') && !w.document.querySelector('[data-nudge-ui]'), 'UI still present');
    tab.innerHTML = '<div role="tab" aria-selected="true">All</div><div role="tab" aria-selected="false">Canceled (3)</div>';
    await waitFor(() => w.document.querySelector('#nudge-launcher'), 6000, 'ui back').catch(() => {});
    check('B3c back on All → the button returns', !!w.document.querySelector('#nudge-launcher'));
  }

  // B4: return found on the order page → Returned · skipped
  {
    const site4 = new Site({ [id(6)]: { age: 12, amazon: 'eligible' } });
    site4.returns = [id(6)];
    const env = new Env(site4, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(6));
    check('B4 on Manage Returns → "↩ Returned · skipped", nothing sent', label(w, id(6)) === '↩ Returned · skipped' && !(env.posts || {})[id(6)] && popTitle(w) === 'Returned – skipped', `${label(w, id(6))} / ${popTitle(w)}`);
  }

  // B6: one click on "Request Reviews" sends the whole page, no daily limit
  {
    const orders = {
      [id(11)]: { age: 12, amazon: 'eligible' },
      [id(12)]: { age: 12, amazon: 'eligible', rowText: '<span>Refund applied</span>' },
      [id(13)]: { age: 12, amazon: 'eligible', pageText: '<div>Refunds</div><div>No refunds issued</div>' },
      [id(14)]: { age: 8, amazon: 'notEligible' },
      [id(15)]: { age: 2, amazon: 'eligible' },
      [id(16)]: { age: 70, amazon: 'eligible' },
      [id(17)]: { age: 20, amazon: 'already' },
      [id(18)]: { age: 15, amazon: 'eligible', pageText: '<kat-badge label="Refunded"></kat-badge>' },
      [id(19)]: { age: 15, req: 'late', lateText: '<div>Refund issued: $12.00</div>', amazon: 'eligible' },
      [id(20)]: { age: 15, amazon: 'eligible', channel: 'Amazon.ca' },
    };
    for (let n = 21; n <= 80; n++) orders[id(n)] = { age: 10 + (n % 20), amazon: 'eligible' };
    const site6 = new Site(orders);
    site6.returns = [id(18), id(19)];
    const env = new Env(site6, { store: S4() });
    const w = await ready(env, env.openList(), 70);
    const end = await sendAll(w);
    const S = (n) => st(env, id(n)).status;
    const sent = Object.keys(env.sends).length;
    check('B6 no confirmation, finished with a summary', /^Done\. Sent 63/.test(end), end);
    check('B6 no daily limit: all 63 eligible orders sent, once each', sent === 63 && Object.values(env.posts).every((c) => c === 1), `sent ${sent}`);
    check('B6 refunds/returns skipped (list label, badge, late text)', S(12) === 'skippedReturn' && S(18) === 'skippedReturn' && S(19) === 'skippedReturn' && !env.posts[id(12)] && !env.posts[id(18)] && !env.posts[id(19)]);
    check('B6 "No refunds issued" is not a refund', S(13) === 'sent');
    check('B6 delivered 4 days ago → not tried yet ("Opens ~tomorrow")', !S(14) && !env.posts[id(14)] && label(w, id(14)) === `Opens ~${shortD(1)}` && S(17) === 'already', label(w, id(14)));
    check('B6 too early / too old never touched', !S(15) && !S(16) && !env.posts[id(15)] && !env.posts[id(16)]);
    check('B6 summary names the next batch day', new RegExp(`already requested\\. Next batch: ${shortD(1)} \\(1 order\\)`).test(end), end);
    check('B6 Amazon.ca order used the Canada marketplace', st(env, id(20)).status === 'sent');
    check('B6 no tabs, no leftover frames', !env.bgTabs && frames(w) === 0 && openTabs(env).length === 1);
    check('B6 green summary leads with the count and keeps dates together', toastOf(w).dataset.tone === 'ok' && toastLines(w).length === 3 && toastLines(w)[0] === '63 review requests sent' && /^Next batch: /.test(toastLines(w)[2]) && /[A-Z][a-z]{2}\u00a0\d/.test(toastOf(w).textContent), JSON.stringify(toastLines(w)));
    check('B6 summary counts every return/refund skipped and every existing request', toastLines(w)[1] === '3 returns/refunds skipped · 1 already requested', toastText(w));
  }

  // B7: quick send rejected → falls back to Amazon's page (Yes) → sent; switches after 2
  {
    const orders = { [id(31)]: { age: 12, amazon: 'eligible', api: '403' }, [id(32)]: { age: 12, amazon: 'eligible', api: '403' }, [id(33)]: { age: 12, amazon: 'eligible' } };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 3);
    await tap(env, w, id(31));
    check('B7 rejected quick send → sent through Amazon\'s page instead', st(env, id(31)).status === 'sent' && env.yesClicks[id(31)] === 1 && env.posts[id(31)] === 1, JSON.stringify(st(env, id(31))));
    await tap(env, w, id(32));
    check('B7 after 2 rejections it switches to Amazon\'s page for good', env.store.settings.method === 'page' && st(env, id(32)).status === 'sent');
    await tap(env, w, id(33));
    check('B7 next order goes straight through the page (no quick request)', st(env, id(33)).status === 'sent' && !env.posts[id(33)] && env.yesClicks[id(33)] === 1);
  }

  // B8: Amazon refuses invisible pages → tab for those orders; remembered
  {
    const site = new Site({ [id(41)]: { age: 12, amazon: 'eligible' }, [id(42)]: { age: 12, amazon: 'eligible' } });
    site.frameBlocked = true;
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    await tap(env, w, id(41));
    check('B8 invisible pages blocked → returns list unreadable, still sent (best effort)', st(env, id(41)).status === 'sent', toastText(w));
  }

  // B9: CAPTCHA while checking an order → stops, explains
  {
    const orders = { [id(51)]: { age: 12, amazon: 'eligible' }, [id(52)]: { age: 12, amazon: 'eligible' } };
    const site9 = new Site(orders);
    site9.returnsLayout = 'captcha';
    const env = new Env(site9, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    const end = await sendAll(w);
    check('B9 CAPTCHA on the returns page → stops before sending anything, says why', /^Stopped\. Amazon showed a CAPTCHA while reading Manage Returns/.test(end) && !env.posts, end);
    check('B9 notice explains, red dot on the button', /CAPTCHA/.test(toastText(w)) && launcherOf(w).querySelector('[data-dot]').style.display === 'inline-block', toastText(w));
    check('B9 sign-in and CAPTCHA stops retain error styling', toastOf(w).dataset.tone === 'err');
  }

  // B10: clicking the running button stops it
  {
    const orders = {};
    for (let n = 61; n <= 70; n++) orders[id(n)] = { age: 12, amazon: 'eligible' };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 10);
    launcherOf(w).click();
    await waitFor(() => /Sending 1 of 10 · Stop/.test(launcherText(w)), 3000, 'running');
    launcherOf(w).click();
    const end = await waitFor(() => idle(w) && statusText(w), 10000, 'stopped');
    check('B10 "Sending 1 of 10 · Stop" → stops after the current order', /^Stopped\./.test(end) && Object.keys(env.sends).length <= 2, `${end} sends=${Object.keys(env.sends).length}`);
  }

  // B11: background restarts mid-order
  {
    const env = new Env(new Site({ [id(71)]: { age: 12, amazon: 'eligible' } }), { store: S4({ method: 'page', switchedDay: localDay() }) });
    let restarted = false;
    env.onOrderPage = () => {
      if (!restarted) {
        restarted = true;
        env.startBackground();
      }
    };
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(71));
    check('B11 survives a background restart', restarted && st(env, id(71)).status === 'sent' && env.yesClicks[id(71)] === 1);
  }

  // B12: new layout (shadow DOM cards, no toolbar)
  {
    const env = new Env(new Site({ [id(81)]: { age: 12, amazon: 'eligible' }, [id(82)]: { age: 1, amazon: 'eligible' } }, 'cards'), { store: S4() });
    const w = await ready(env, env.openList(), 2);
    check('B12 floating button when there is no toolbar', launcherOf(w).classList.contains('nudge-floating'));
    await tap(env, w, id(81));
    check('B12 pills in shadow DOM work; card not opened', st(env, id(81)).status === 'sent' && !env.cardClicks && /^Opens ~/.test(label(w, id(82))), label(w, id(82)));
  }

  // B13: two tabs can't send at the same time
  {
    const env = new Env(new Site({ [id(91)]: { age: 12, amazon: 'eligible', apiDelay: 3500 }, [id(92)]: { age: 12, amazon: 'eligible' } }), { store: S4() });
    const w1 = await ready(env, env.openList(), 2);
    const w2 = await ready(env, env.openList(), 2);
    btnOf(w1, id(91)).click();
    await waitFor(() => env.store.currentJob, 3000, 'job 1');
    btnOf(w2, id(92)).click();
    await waitFor(() => /Another order is still being processed/.test(toastText(w2)), 8000, 'busy');
    await waitFor(() => !env.store.currentJob && st(env, id(91)).status === 'sent', 10000, 'job 1');
    check('B13 second tab refused while the first is sending', !(env.posts || {})[id(92)]);
  }

  // B14: order page you open yourself: no extension UI
  {
    const env = new Env(new Site({ [id(95)]: { age: 12, amazon: 'eligible' } }), { store: S4() });
    const { id: t } = env.createTab(`https://sellercentral.amazon.com/orders-v3/order/${id(95)}`);
    await sleep(400);
    const w = env.win(t);
    check('B14 no pills or button on an order page', countPills(w) === 0 && !launcherOf(w));
  }

  // B15: two errors in a row stop the run
  {
    // Amazon refuses the quick send outright (403) and its own page is broken: real errors, nothing sent.
    const orders = { [id(101)]: { age: 12, amazon: 'blank', api: '403' }, [id(102)]: { age: 12, amazon: 'blank', api: '403' }, [id(103)]: { age: 12, amazon: 'eligible' } };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 3);
    const end = await sendAll(w);
    check('B15 stops after 2 errors in a row', /2 errors in a row/.test(end) && !(env.posts || {})[id(103)], end);
    check('B15 red "Error – tap" pills', label(w, id(101)) === 'Error – tap' && label(w, id(102)) === 'Error – tap');
  }

  // B16: Amazon shows Yes even when not eligible (page method) → "Not eligible yet", not closed
  {
    const env = new Env(new Site({ [id(111)]: { age: 12, amazon: 'notEligible' } }), { store: S4({ method: 'page', switchedDay: localDay() }) });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(111));
    check('B16 Yes then "not eligible" → Not eligible yet (retry tomorrow)', st(env, id(111)).status === 'notEligible' && env.yesClicks[id(111)] === 1);
  }

  // B17: error pill → "Request review" in the popup
  {
    const orders = { [id(121)]: { age: 12, amazon: 'blank', api: '403' } };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(121));
    check('B17 error popup opens automatically', popTitle(w) === "Didn't go through" && /Tap to see why/.test(toastText(w)));
    orders[id(121)].amazon = 'eligible';
    delete orders[id(121)].api;
    popOf(w).querySelector('.nudge-pop-action').click();
    await waitFor(() => st(env, id(121)).status === 'sent' && idle(w), 10000, 'retry');
    check('B17 "Request review" in the popup sends it', label(w, id(121)) === 'Sent ✓');
  }

  // B18: nothing to send → says so, and what's coming up
  {
    const orders = { [id(131)]: { age: 3, amazon: 'eligible' }, [id(132)]: { age: 4, amazon: 'eligible' }, [id(133)]: { age: 1, amazon: 'eligible' }, [id(134)]: { age: 60, amazon: 'eligible' } };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 4);
    launcherOf(w).click();
    await waitFor(() => toastText(w), 3000, 'notice');
    check('B18 nothing eligible → "Nothing to send" + next batch day', new RegExp(`^Nothing to send right now\\. Next batch: ${shortD(5)} \\(1 order\\), then ${shortD(6)} \\(1 order\\)`).test(toastText(w)), toastText(w));
    check('B18 nothing was sent or opened', !env.posts && !Object.keys(env.visits).length);
  }

  // B19: a message from an earlier order's job can never move or finish the current one
  {
    const env = new Env(new Site({ [id(141)]: { age: 12, req: 'none' } }));
    const res = await env.toBackground({ type: 'runJob', job: { orderId: id(141), url: `https://sellercentral.amazon.com/orders-v3/order/${id(141)}`, mode: 'tab' } }, { id: 0, url: '' }, { closed: false });
    await waitFor(() => env.store.currentJob && env.store.currentJob.activeTabId, 2000, 'job');
    const t = { id: env.store.currentJob.activeTabId, url: '' };
    const wrong = await env.toBackground({ type: 'stage', stage: 'confirmPage', jobId: 'an-earlier-job' }, t, { closed: false });
    const none = await env.toBackground({ type: 'jobResult', result: { status: 'sent' } }, t, { closed: false });
    check('B19 stage/result without this job\'s id are ignored', res.ok && !!res.jobId && wrong === false && none === false && !!env.store.currentJob && !(env.store.statuses || {})[id(141)]);
    await env.toBackground({ type: 'abortJob', orderId: id(141) }, { id: 999, url: 'x' }, { closed: false });
  }


  // R1: an order with a pending return on Manage Returns (new layout) is skipped
  {
    const site = new Site({ [id(301)]: { age: 12, amazon: 'eligible' }, [id(302)]: { age: 14, amazon: 'eligible' }, [id(303)]: { age: 12, amazon: 'eligible' } });
    site.returns = [id(302), '111-9999999-0000001', id(302)];
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 3);
    const end = await sendAll(w);
    check('R1 pending return (not shown on orders page) → skipped, never sent', st(env, id(302)).status === 'skippedReturn' && !env.posts[id(302)] && label(w, id(302)) === '↩ Returned · skipped', label(w, id(302)));
    check('R1 others sent; summary counts the skip', st(env, id(301)).status === 'sent' && st(env, id(303)).status === 'sent' && /Sent 2 · 1 return\/refund skipped/.test(end), end);
    check('R1 no leftover frames', frames(w) === 0);
  }

  // R2: new layout unreadable → classic, 23 returns across pages
  {
    const orders = { [id(311)]: { age: 12, amazon: 'eligible' }, [id(312)]: { age: 12, amazon: 'eligible' } };
    const many = [];
    for (let n = 0; n < 22; n++) many.push(`112-5555555-${String(n).padStart(7, '0')}`);
    const site = new Site(orders);
    site.returnsLayout = 'newBroken';
    site.returns = [...many, id(312)]; // the order to skip is on the last page
    site.classicSizes = false;
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    await sendAll(w);
    check('R2 classic fallback, clicks Next through every page, finds the return on page 3', env.returnPages === 2 && st(env, id(312)).status === 'skippedReturn' && !env.posts[id(312)] && st(env, id(311)).status === 'sent', `pages=${env.returnPages} ${st(env, id(312)).status}`);

    // with the per-page menu: switches to 50 and needs no Next
    const site2 = new Site({ [id(313)]: { age: 12, amazon: 'eligible' } });
    site2.returnsLayout = 'newBroken';
    site2.returns = [...many, id(313)];
    const env2 = new Env(site2, { store: S4() });
    const w2 = await ready(env2, env2.openList(), 1);
    await sendAll(w2);
    check('R2 picks 50 per page instead of paging', env2.sizeChanged === 50 && !env2.returnPages && st(env2, id(313)).status === 'skippedReturn' && !env2.posts);
  }

  // R5: a sign-in page while reading returns stops the run
  {
    const site = new Site({ [id(341)]: { age: 12, amazon: 'eligible' } });
    site.returnsLayout = 'login';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check('R5 sign-in page on Manage Returns → stopped, nothing sent', /^Stopped\. Amazon asked you to sign in/.test(end) && !env.posts, end);
  }

  // R4: Seller Central's own "Manage Returns" menu link is used first
  {
    const site = new Site({ [id(331)]: { age: 12, amazon: 'eligible' }, [id(332)]: { age: 12, amazon: 'eligible' } });
    site.returns = [id(332)];
    site.returnsLayout = 'newBroken'; // the built-in addresses would fail…
    site.menuReturns = true; // …but the menu link works
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    await sendAll(w);
    check('R4 menu link to Manage Returns used; return skipped', site.menuHit && st(env, id(332)).status === 'skippedReturn' && st(env, id(331)).status === 'sent');
  }

  // F1–F3: FBA returns (their own page, one click from Manage Returns)
  for (const via of ['link', 'menu', 'manage']) {
    const site = new Site({ [id(351)]: { age: 12, amazon: 'eligible' }, [id(352)]: { age: 14, amazon: 'eligible' } });
    site.fbaVia = via;
    site.fbaReturns = [{ id: id(352), days: 45 }]; // only shows with the 90-day filter
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    const end = await sendAll(w);
    check(`F ${via}: FBA return found (widest date range) and skipped; others sent`, env.fbaWide && st(env, id(352)).status === 'skippedReturn' && !(env.posts || {})[id(352)] && st(env, id(351)).status === 'sent' && !/couldn't be read/.test(end), end);
  }
  {
    // Return authorized but not refunded yet: found when the page can filter by authorized date.
    const site = new Site({ [id(356)]: { age: 12, amazon: 'eligible' }, [id(357)]: { age: 12, amazon: 'eligible' } });
    site.fbaVia = 'link';
    site.fbaAuthFilter = true;
    site.fbaReturns = [{ id: id(357), days: 3, refunded: false }];
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    await sendAll(w);
    check('F authorized-date filter used when offered → unrefunded FBA return skipped', env.fbaAuth && st(env, id(357)).status === 'skippedReturn' && st(env, id(356)).status === 'sent');
  }
  {
    const site = new Site({ [id(355)]: { age: 12, amazon: 'eligible' } });
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check('F no FBA returns page on the account → nothing extra, no warning', st(env, id(355)).status === 'sent' && /^Done\. Sent 1\.$/.test(end), end);
  }

  // R3: list can't be fully read → nothing sent at all
  {
    const many = [];
    for (let n = 0; n < 15; n++) many.push(`112-6666666-${String(n).padStart(7, '0')}`);
    const site = new Site({ [id(321)]: { age: 12, amazon: 'eligible' } });
    site.returnsLayout = 'newBroken';
    site.returns = many;
    site.classicSizes = false;
    site.classicNext = false;
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    const end3 = await sendAll(w);
    check('R3 list only partly readable → not trusted; sends, notes it', st(env, id(321)).status === 'sent' && /Manage Returns couldn't be read/.test(end3), end3);

    const site2 = new Site({ [id(322)]: { age: 12, amazon: 'eligible', rowText: '<span class="badge">Refunded</span>' }, [id(323)]: { age: 12, amazon: 'eligible' } });
    site2.returnsLayout = 'down';
    const env2 = new Env(site2, { store: S4() });
    const w2 = await ready(env2, env2.openList(), 2);
    await sendAll(w2);
    check('R3 without Manage Returns, orders-page "Refunded" is still skipped', st(env2, id(322)).status === 'skippedReturn' && !(env2.posts || {})[id(322)] && st(env2, id(323)).status === 'sent');
  }

  // P1: pages through Amazon's list until a page reaches orders past 30 days
  {
    const ages = [2, 3, 9, 10, 10, 11, 12, 13, 20, 25, 28, 33, 40, 50, 60, 70, 80, 90];
    const orders = {};
    ages.forEach((a, k) => (orders[id(400 + k)] = { age: a, amazon: 'eligible' }));
    const site = new Site(orders);
    site.pageSize = 5;
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 5);
    const end = await sendAll(w);
    const want = ages.filter((a) => a >= 9 && a <= 34).length;
    check('P1 continues to page 2 and 3, stops after the page with a 40-day-old order', env.listPages === 2 && Object.keys(env.sends).length === want, `pages=${env.listPages} sent=${Object.keys(env.sends).length}/${want}`);
    check('P1 summary covers every page and the next batch from page 1', new RegExp(`^Done\\. Sent ${want} across 3 pages\\. Next batch: `).test(end), end);
    check('P1 compact summary shows pages and the next date', toastLines(w)[1] === '3 pages' && !!toastOf(w).querySelector('.nudge-next'));
  }

  // P2: first page has nothing ready yet → still checks the next page
  {
    const orders = {};
    [1, 2, 2, 3, 12, 14].forEach((a, k) => (orders[id(430 + k)] = { age: a, amazon: 'eligible' }));
    const site = new Site(orders);
    site.pageSize = 4;
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 4);
    const end = await sendAll(w);
    check('P2 empty first page → page 2 orders still sent, then stops at the last page', env.listPages === 1 && Object.keys(env.sends).length === 2, end);
  }

  // D1: old results are dropped a day after their window closes
  {
    const store = S4();
    store.statuses = {
      [id(450)]: { status: 'sent', closesOn: localDay(daysAgo(2)), checkedAt: Date.now() - 40 * 86400000, checkedDay: 'x' },
      [id(451)]: { status: 'sent', orderDate: localDay(daysAgo(50)), checkedAt: Date.now(), checkedDay: 'x' },
      [id(452)]: { status: 'sent', closesOn: localDay(), orderDate: localDay(daysAgo(20)), checkedAt: Date.now(), checkedDay: 'x' },
      [id(453)]: { status: 'sent', orderDate: localDay(daysAgo(30)), checkedAt: Date.now(), checkedDay: 'x' },
    };
    const env = new Env(new Site({}), { store });
    await sleep(100);
    const left = Object.keys(env.store.statuses).sort().join(',');
    check('D1 closed windows forgotten; open ones kept', left === [id(452), id(453)].join(','), left);
  }

  // D2: a fallback from yesterday is forgotten: quick send is tried again today
  {
    const env = new Env(new Site({ [id(460)]: { age: 12, amazon: 'eligible' } }), { store: S4({ method: 'page', frameBlocked: true, switchedDay: localDay(daysAgo(1)) }) });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(460));
    check('D2 new day → quick send again', st(env, id(460)).status === 'sent' && env.posts[id(460)] === 1 && !env.bgTabs && !env.yesClicks[id(460)]);
    check('D2 sent orders remember when their window closes', /^\d{4}-\d{2}-\d{2}$/.test(st(env, id(460)).closesOn || ''));
  }

  // C1–C5: "Request review" only once Amazon should allow it (5 days after delivery)
  {
    const orders = {
      [id(201)]: { age: 6, transit: 5, amazon: 'notEligible' }, // delivered yesterday → opens in 4 days
      [id(202)]: { age: 6, transit: 8, status: 'delivered', amazon: 'eligible' }, // delivered early (before deliver-by) → at most today+5
      [id(203)]: { age: 10, transit: 4, status: 'inTransit', amazon: 'notEligible' }, // late: still in transit
      [id(204)]: { age: 7, noDeliverBy: true, status: 'none', amazon: 'notEligible' }, // no deliver-by: order date + 3 + 5
      [id(205)]: { age: 9, noDeliverBy: true, status: 'none', amazon: 'eligible' },
      [id(206)]: { age: 12, amazon: 'eligible' }, // delivered 8 days ago → open
    };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 6);
    check('C1 order placed 6 days ago but delivered yesterday → "Opens" in 4 days', label(w, id(201)) === `Opens ~${shortD(4)}`, label(w, id(201)));
    check('C2 marked delivered before its deliver-by date → opens by today + 5', label(w, id(202)) === `Opens ~${shortD(5)}`, label(w, id(202)));
    check('C3 still in transit past its deliver-by date → opens after tomorrow + 5', label(w, id(203)) === `Opens ~${shortD(6)}`, label(w, id(203)));
    check('C4 no deliver-by date → order date + 8 days', label(w, id(204)) === `Opens ~${shortD(1)}` && label(w, id(205)) === 'Request review', `${label(w, id(204))} / ${label(w, id(205))}`);
    const end = await sendAll(w);
    check('C5 Request Reviews only sends the ones that should be open', env.sends[id(205)] === 1 && env.sends[id(206)] === 1 && Object.keys(env.posts).length === 2, JSON.stringify(env.posts));
    check('C5 no "eligible, then not eligible" surprises', !Object.values(env.store.statuses || {}).some((r) => r.status === 'notEligible'), end);
  }


  // V: quick read-only lookups keep labels honest; saved results are only a fallback
  {
    const today = localDay();
    const y = localDay(daysAgo(1));
    const store = S4();
    store.statuses = {
      [id(603)]: { status: 'error', detail: 'Timed out waiting for Amazon.', checkedDay: today, checkedAt: Date.now() },
      [id(605)]: { status: 'unknown', detail: "Couldn't confirm it went through.", checkedDay: y, checkedAt: Date.now() - 86400000 },
      [id(606)]: { status: 'greyed', checkedDay: y, checkedAt: Date.now() - 86400000 },
    };
    const orders = {
      [id(601)]: { age: 12, amazon: 'already' }, // requested outside the extension
      [id(602)]: { age: 12, amazon: 'eligible' },
      [id(603)]: { age: 12, amazon: 'already' },
      [id(605)]: { age: 12, amazon: 'already' }, // "Needs a look" that did go through
      [id(606)]: { age: 12, amazon: 'eligible' }, // an old 0.8.2 guess
      [id(607)]: { age: 6, amazon: 'notEligible' }, // not open yet
    };
    const site = new Site(orders);
    site.getMode = 'json';
    const env = new Env(site, { store });
    const t0 = Date.now();
    const w = await ready(env, env.openList(), 6);
    await waitFor(() => label(w, id(601)) === 'Already requested' && label(w, id(605)) === 'Sent ✓' && label(w, id(603)) === 'Already requested', 15000, 'lookups').catch(() => {});
    const L = (n) => label(w, id(n));
    check('V1 requested outside the extension → "Already requested" before any tap', L(601) === 'Already requested', L(601));
    check('V2 eligible order stays "Request review"', L(602) === 'Request review', L(602));
    check('V3 a saved error is replaced by Amazon\'s answer', L(603) === 'Already requested', L(603));
    check('V4 "Needs a look" from an earlier day is settled: Amazon has the request → "Sent ✓"', L(605) === 'Sent ✓' && st(env, id(605)).status === 'sent', L(605));
    check('V5 old greyed-button guesses are forgotten', L(606) === 'Request review', L(606));
    check('V6 lookups are fast: whole page in a few seconds', Date.now() - t0 < 12000, `${Date.now() - t0} ms`);
    check('V7 lookups never send, open pages or press Yes', !env.posts && !Object.keys(env.visits).length && !Object.keys(env.yesClicks).length && !Object.keys(env.sends).length);
    await waitFor(() => st(env, id(607)).verifiedDay === today, 10000, '607').catch(() => {});
    check('V8 not-yet-open order: Amazon says not yet → stays "Opens ~"', /^Opens ~/.test(L(607)) && st(env, id(607)).status === 'notEligible', `${L(607)} ${st(env, id(607)).status}`);
    const end = await sendAll(w);
    check('V9 Request Reviews only sends the eligible ones', env.sends[id(602)] === 1 && env.sends[id(606)] === 1 && !env.posts[id(601)] && !env.posts[id(603)], JSON.stringify(env.posts));
    check('V9 summary', /^Done\. Sent 2\b/.test(end), end);
    const before = JSON.stringify(env.gets);
    const w2 = await ready(env, env.openList(), 6);
    await sleep(2500);
    check('V10 same-day reload → same labels, no new lookups', label(w2, id(601)) === 'Already requested' && label(w2, id(602)) === 'Sent ✓' && JSON.stringify(env.gets) === before, JSON.stringify(env.gets));
  }

  // V11: an endpoint that answers nothing useful → labels untouched, checking stops after 3 tries
  {
    const orders = {};
    for (let i = 611; i <= 616; i++) orders[id(i)] = { age: 12, amazon: i === 611 ? 'already' : 'eligible' };
    const env = new Env(new Site(orders), { store: S4() });
    const w = await ready(env, env.openList(), 6);
    const lookups = () => Object.values(env.gets || {}).reduce((a, b) => a + b, 0);
    await waitFor(() => lookups() >= 5, 12000, 'five lookups').catch(() => {});
    await sleep(1500); // a sixth would show up here
    check('V11 unclear replies change nothing and nothing turns red', Object.keys(orders).every((k) => label(w, k) === 'Request review'), Object.keys(orders).map((k) => label(w, k)).join(' | '));
    check('V11 gives up after 5 unreadable replies', Object.values(env.gets || {}).reduce((a, b) => a + b, 0) === 5, JSON.stringify(env.gets));
    const end = await sendAll(w);
    check('V12 the send gets Amazon\'s real answer: already → "Already requested", no error', label(w, id(611)) === 'Already requested' && /1 already requested/.test(end) && !/error/i.test(end), end);
  }

  // V13: clicking Request Reviews answers right away (spinner) and nothing waits long
  {
    const orders = {};
    for (let i = 621; i <= 626; i++) orders[id(i)] = { age: 12, amazon: 'eligible' };
    const site = new Site(orders);
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 6);
    await sleep(1400); // lookups under way
    launcherOf(w).click();
    const dot = launcherOf(w).querySelector('[data-dot]');
    check('V13 spinner shows the moment the button is clicked', launcherOf(w).getAttribute('aria-busy') === 'true' && /nudge-spin/.test(dot.style.animation), dot.style.animation);
    await waitFor(() => idle(w) && statusText(w), 60000, 'batch');
    check('V13 every order sent once, no leftovers', Object.keys(orders).every((k) => env.sends[k] === 1 && env.posts[k] === 1) && !env.store.currentJob && w.document.querySelectorAll('iframe').length === 0, JSON.stringify(env.posts));
  }

  // V14: Amazon's page says both "not eligible" and "already requested" → already
  {
    const store = S4({ method: 'page', frameBlocked: false, switchedDay: localDay() });
    const env = new Env(new Site({ [id(631)]: { age: 12, amazon: 'alreadyNoYes' } }), { store });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(631));
    check('V14 "already requested" wins over "not eligible" on Amazon\'s page', st(env, id(631)).status === 'already' && label(w, id(631)) === 'Already requested', `${st(env, id(631)).status} / ${label(w, id(631))}`);
  }

  // V15: an unfamiliar reason from Amazon is not guessed at
  {
    const env = new Env(new Site({ [id(641)]: { age: 12, amazon: 'eligible', reason: 'REVIEW_REQUEST_SOMETHING_NEW' } }), { store: S4() });
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, id(641));
    check('V15 unknown Amazon reason → falls back to Amazon\'s page, not "not eligible"', st(env, id(641)).status !== 'notEligible', st(env, id(641)).status + ' ' + st(env, id(641)).detail);
  }


  // X: Option-click diagnostic is read-only and shows Amazon's answers
  {
    const orders = { [id(701)]: { age: 12, amazon: 'eligible' }, [id(702)]: { age: 12, amazon: 'already' }, [id(703)]: { age: 12, amazon: 'eligible' } };
    const site = new Site(orders);
    site.getMode = 'json';
    site.returns = [id(703)];
    site.fbaVia = 'link';
    site.fbaReturns = [];
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 3);
    await waitFor(() => label(w, id(703)) === '↩ Returned · skipped', 20000, 'return marked on load').catch(() => {});
    await sleep(1500);
    launcherOf(w).dispatchEvent(new w.MouseEvent('click', { bubbles: true, altKey: true }));
    await waitFor(() => /Use Copy/.test((w.document.querySelector('#nudge-diag textarea') || {}).value || ''), 60000, 'diagnostic');
    const txt = w.document.querySelector('#nudge-diag textarea').value;
    check('X1 diagnostic compares every label with Amazon', new RegExp(`${id(701)} · Request review · [^·]+ · can be requested`).test(txt) && new RegExp(`${id(702)} · Already requested · [^·]+ · already requested`).test(txt) && /agree with Amazon: 3 · disagree \(⚠\): 0/.test(txt), txt);
    check('X3 diagnostic reports both returns lists and where each return came from', /Manage Returns \(seller-fulfilled\): read via .* · 1 order with a return/.test(txt) && /Manage FBA returns: read · 0 orders/.test(txt) && new RegExp(`${id(703)} · ↩ Returned · skipped · .* · Manage Returns`).test(txt), txt);
    check('X4 a returned order is labelled on page load, before any run', label(w, id(703)) === '↩ Returned · skipped' && !(env.posts || {})[id(703)]);
    check('X2 diagnostic sends nothing and presses nothing', !env.posts && !Object.keys(env.yesClicks).length && !Object.keys(env.sends).length && idle(w));
  }


  // G: a run asks Amazon first and only sends what Amazon confirms today
  {
    const orders = {
      [id(801)]: { age: 20, amazon: 'eligible' },
      [id(802)]: { age: 38, amazon: 'notEligible' }, // estimate says still open; Amazon says the window closed
      [id(803)]: { age: 25, amazon: 'already' }, // requested elsewhere
      [id(804)]: { age: 22, amazon: 'notEligible' },
    };
    const site = new Site(orders);
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 4);
    launcherOf(w).click(); // straight away, before background lookups finish
    const sawChecking = await waitFor(() => /Checking \d+ of \d+ with Amazon/.test(launcherText(w)), 5000, 'checking label').then(() => true, () => false);
    const end = await waitFor(() => idle(w) && statusText(w), 60000, 'run');
    check('G1 run shows "Checking N of M with Amazon" first', sawChecking);
    check('G2 only the order Amazon confirmed is sent', env.posts && env.posts[id(801)] === 1 && !env.posts[id(802)] && !env.posts[id(803)] && !env.posts[id(804)], JSON.stringify(env.posts));
    check('G3 labels come from Amazon: already / not now', label(w, id(803)) === 'Already requested' && label(w, id(801)) === 'Sent ✓' && !/Request review/.test(label(w, id(802))), `${label(w, id(802))} | ${label(w, id(803))}`);
    check('G4 no errors in the summary', /^Done\. Sent 1\b/.test(end) && !/error/i.test(end), end);
  }

  // G5: tapping one order also asks first
  {
    const site = new Site({ [id(811)]: { age: 20, amazon: 'notEligible' } });
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    await stopBackground(env);
    btnOf(w, id(811)).click();
    await waitFor(() => st(env, id(811)).status === 'notEligible' && idle(w) && label(w, id(811)) !== 'Sending…', 15000, 'tap');
    check('G5 tap on an order Amazon says is not open → nothing sent', !env.posts, JSON.stringify(env.posts));
  }


  // F-empty: an FBA returns page with no returns (a seller who doesn't use FBA) counts as read
  {
    const site = new Site({ [id(901)]: { age: 12, amazon: 'eligible' } });
    site.getMode = 'json';
    site.fbaVia = 'link';
    site.fbaReturns = [];
    site.fbaEmptyText = 'No results found';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    await sleep(1500);
    launcherOf(w).dispatchEvent(new w.MouseEvent('click', { bubbles: true, altKey: true }));
    await waitFor(() => /Use Copy/.test((w.document.querySelector('#nudge-diag textarea') || {}).value || ''), 60000, 'diagnostic');
    const txt = w.document.querySelector('#nudge-diag textarea').value;
    check('F-empty: empty FBA returns page → read, 0 orders (not "couldn\'t be read")', /Manage FBA returns: read · 0 orders/.test(txt), txt.split('\n').slice(1, 5).join(' / '));
  }


  // ===== Pre-1.0 review: each finding reproduced, then checked fixed =====

  // H1: reloading the page while a request is in flight never leads to a second send
  {
    const X = id(1001);
    const site = new Site({ [X]: { age: 12, amazon: 'eligible', apiDelay: 1500 } });
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    const tabId = env.openList();
    let w = await ready(env, tabId, 1);
    await waitFor(() => st(env, X).verifiedDay === localDay(), 8000, 'lookup');
    btnOf(w, X).click();
    await waitFor(() => env.store.currentJob && env.store.currentJob.stage === 'clickedYes', 5000, 'clickedYes');
    env.load(env.tabs.get(tabId), 'https://sellercentral.amazon.com/orders-v3/mfn/shipped'); // reload mid-send
    w = await ready(env, tabId, 1);
    await waitFor(() => !env.store.currentJob, 3000, 'job closed on reload').catch(() => {});
    check('H1 reload closes the in-flight job right away (no 4-minute "busy")', !env.store.currentJob, JSON.stringify(env.store.currentJob));
    // Right after the reload Amazon may still be processing it: "Needs a look" (or "Sent ✓" if it already answers).
    await waitFor(() => env.sends[X] && (st(env, X).status === 'sent' || st(env, X).lookedAt), 8000, 'looked').catch(() => {});
    if (st(env, X).status === 'unknown') {
      env.store.statuses[X].lookedAt = Date.now() - 11 * 60 * 1000; // ten minutes later…
      w = await ready(env, env.openList(), 1); // …the page is opened again
    }
    // Storage can settle before the page repaints its label.
    await waitFor(() => st(env, X).status === 'sent' && label(w, X) === 'Sent ✓', 8000, 'settled').catch(() => {});
    check('H1 a lookup settles it: Amazon has the request → "Sent ✓"', st(env, X).status === 'sent' && label(w, X) === 'Sent ✓', `${st(env, X).status} ${label(w, X)}`);
    btnOf(w, X).click();
    await sleep(600);
    check('H1 one request in total, never a second', env.posts[X] === 1 && !env.yesClicks[X], `posts=${env.posts[X]}`);
  }

  // H2: a request whose reply is lost is confirmed with Amazon, never re-sent blindly
  {
    const X = id(1011);
    const site = new Site({ [X]: { age: 12, amazon: 'eligible' } });
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    await sleep(1500);
    const orig = env.api.bind(env);
    env.api = async (u, o) => {
      if (o.method === 'POST') {
        await orig(u, o); // Amazon processed it…
        throw new TypeError('Failed to fetch'); // …but the reply was lost
      }
      return orig(u, o);
    };
    await tap(env, w, X);
    check('H2 lost reply + Amazon has the request → "Sent ✓", no retry', st(env, X).status === 'sent' && env.posts[X] === 1 && !env.yesClicks[X], `${st(env, X).status} posts=${env.posts[X]} yes=${env.yesClicks[X] || 0}`);

    const Y = id(1012);
    const site2 = new Site({ [Y]: { age: 12, amazon: 'eligible' } });
    site2.getMode = 'json';
    const env2 = new Env(site2, { store: S4() });
    const w2 = await ready(env2, env2.openList(), 1);
    await sleep(1500);
    env2.api = async (u, o) => (o.method === 'POST' ? { type: 'basic', status: 503, json: async () => { throw new Error('html'); } } : Env.prototype.api.call(env2, u, o));
    await tap(env2, w2, Y);
    check('H2 server error and Amazon still accepts one → sent through Amazon\'s page, once', st(env2, Y).status === 'sent' && env2.yesClicks[Y] === 1, `${st(env2, Y).status} yes=${env2.yesClicks[Y] || 0}`);
  }

  // H3: a Manage Returns list that shows each order number twice is still read to the end
  {
    const keep = id(1021);
    const ret = id(1022);
    const many = [];
    for (let n = 0; n < 22; n++) many.push(`112-5555555-${String(n).padStart(7, '0')}`);
    const site = new Site({ [keep]: { age: 12, amazon: 'eligible' }, [ret]: { age: 12, amazon: 'eligible' } });
    site.returnsLayout = 'newBroken'; // classic list: 10 per page, Next button
    site.classicSizes = false;
    site.returns = [...many, ret]; // 23 returns; the one that matters is on page 3
    const base = site.classicReturns.bind(site);
    site.classicReturns = function () {
      const page = base();
      return {
        ...page,
        script: (w, e) => {
          page.script(w, e);
          const obs = new w.MutationObserver(() => {
            for (const row of w.document.querySelectorAll('.row:not([data-dup])')) {
              row.setAttribute('data-dup', '');
              row.insertAdjacentHTML('beforeend', ` <span>Order ${row.querySelector('a').textContent}</span>`);
            }
          });
          obs.observe(w.document.getElementById('list'), { childList: true, subtree: true });
        },
      };
    };
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    const end = await sendAll(w);
    check('H3 duplicated order numbers: all 3 pages read, the page-3 return skipped', env.returnPages === 2 && st(env, ret).status === 'skippedReturn' && !(env.posts || {})[ret] && st(env, keep).status === 'sent', `pages=${env.returnPages} ${st(env, ret).status} | ${end}`);
  }

  // H4: an FBA returns page that doesn't load is reported in the summary
  {
    const keep = id(1031);
    const site = new Site({ [keep]: { age: 12, amazon: 'eligible' } });
    site.fbaVia = 'link';
    site.fbaReturns = [];
    site.fbaPage = () => ({ html: '<h1>Loading…</h1>' }); // the FBA page never shows up
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check('H4 FBA returns unreadable → the summary says so', /Manage FBA returns couldn't be read/.test(end), end);
    check('H4 partial coverage overrides the green success state', toastOf(w).dataset.tone === 'warn' && toastLines(w)[0] === '1 sent · Returns check incomplete' && toastText(w).includes('FBA'), toastText(w));
  }

  // H5: a slow Amazon page that answers late can't finish the next order's job
  {
    const X = id(1041);
    const Y = id(1042);
    const site = new Site({ [X]: { age: 12, amazon: 'eligible', req: 'none', result: 'none' }, [Y]: { age: 12, amazon: 'eligible' } });
    const env = new Env(site, { store: S4({ method: 'page', switchedDay: localDay() }) });
    const orig = Env.prototype.frameLoad;
    env.frameLoad = async function (frame, url, tab) {
      if (/\/messaging\/reviews/.test(url)) await sleep(900);
      return orig.call(this, frame, url, tab);
    };
    const w = await ready(env, env.openList(), 2);
    await sleep(1500);
    btnOf(w, X).click();
    await waitFor(() => st(env, X).status && idle(w), 20000, 'X').catch(() => {});
    btnOf(w, Y).click();
    await waitFor(() => st(env, Y).status && idle(w) && !env.store.currentJob, 20000, 'Y').catch(() => {});
    await sleep(3000); // X's page is still "answering" in the background
    check('H5 the next order gets its own answer ("Sent ✓"), untouched by the slow one', st(env, Y).status === 'sent' && label(w, Y) === 'Sent ✓', `${st(env, Y).status} ${st(env, Y).detail}`);
  }

  // M1: lookups that failed at page load get a fresh chance when a run starts; a sign-in stops the run
  {
    const orders = {};
    for (let n = 1; n <= 5; n++) orders[id(1050 + n)] = { age: 12, amazon: 'eligible' };
    orders[id(1059)] = { age: 25, amazon: 'notEligible' }; // estimate says open; Amazon says no
    const site = new Site(orders);
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    let failGets = 5;
    env.api = async (u, o) => (o.method === 'GET' && failGets-- > 0 ? { type: 'basic', status: 503, json: async () => { throw new Error('html'); } } : Env.prototype.api.call(env, u, o));
    const w = await ready(env, env.openList(), 6);
    await sleep(3500);
    const end = await sendAll(w);
    check('M1 the run asks Amazon again and never sends to the order Amazon refuses', !(env.posts || {})[id(1059)] && Object.keys(env.sends).length === 5, `${JSON.stringify(env.posts)} | ${end}`);

    const site2 = new Site({ [id(1061)]: { age: 12, amazon: 'eligible' } });
    site2.getMode = 'json';
    const env2 = new Env(site2, { store: S4() });
    const w2 = await ready(env2, env2.openList(), 1);
    await sleep(1500);
    env2.api = async () => ({ type: 'opaqueredirect', status: 0, json: async () => { throw new Error('none'); } });
    for (const k of Object.keys(env2.store.statuses || {})) env2.store.statuses[k].verifiedDay = localDay(daysAgo(1));
    const end2 = await sendAll(w2);
    check('M1 signed out: the run stops and says so, nothing sent', /sign in again/.test(end2) && !Object.keys(env2.sends).length, end2);
  }

  // M2: a returned order on a page opened later (Amazon's Next) is marked, not "Request review"
  {
    const orders = {};
    [5, 6, 7, 8, 9, 10].forEach((a, k) => (orders[id(1070 + k)] = { age: 10 + k, amazon: 'eligible' }));
    const site = new Site(orders);
    site.pageSize = 3;
    site.getMode = 'json';
    const onPage2 = id(1074);
    site.returns = [onPage2];
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 3);
    await sleep(3000);
    w.document.querySelector('.a-last a').click();
    await waitFor(() => btnOf(w, onPage2) && btnOf(w, onPage2).isConnected, 5000, 'page 2');
    await waitFor(() => label(w, onPage2) === '↩ Returned · skipped', 5000, 'marked').catch(() => {});
    check('M2 return on a later page → "↩ Returned · skipped" right away', label(w, onPage2) === '↩ Returned · skipped', label(w, onPage2));
  }

  // M3: two quick taps never start two orders at once
  {
    const orders = {};
    for (let n = 1; n <= 4; n++) orders[id(1080 + n)] = { age: 12, amazon: 'eligible', apiDelay: 300 };
    const site = new Site(orders);
    site.getMode = 'json';
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 4);
    await sleep(600);
    btnOf(w, id(1083)).click();
    btnOf(w, id(1084)).click(); // a double tap: both land before anything is awaited
    const seen = new Set();
    for (const end = Date.now() + 5000; Date.now() < end; ) {
      if (toastText(w)) seen.add(toastText(w));
      await sleep(20);
    }
    check('M3 second tap while the first is sending does nothing but explain; only the first is sent', st(env, id(1083)).status === 'sent' && !(env.posts || {})[id(1084)] && ![...seen].some((t) => /another tab/.test(t)), JSON.stringify([...seen]));
  }

  // L1/L2: every return counted once; a stop that isn't a click still shows the summary
  {
    const site = new Site({ [id(1091)]: { age: 12, amazon: 'eligible' }, [id(1092)]: { age: 12, amazon: 'eligible' } });
    site.returns = [id(1091)];
    const env = new Env(site, { store: S4() });
    const w = await ready(env, env.openList(), 2);
    const end = await sendAll(w);
    check('L1 a return is counted once in the summary', /^Done\. Sent 1 · 1 return\/refund skipped\./.test(end), end);

    const orders = {};
    [10, 11, 12, 13].forEach((a, k) => (orders[id(1093 + k)] = { age: a, amazon: 'eligible' }));
    const site2 = new Site(orders);
    site2.pageSize = 2;
    const env2 = new Env(site2, { store: S4() });
    const w2 = await ready(env2, env2.openList(), 2);
    const a = w2.document.querySelector('.a-last a');
    a.replaceWith(a.cloneNode(true)); // Next is enabled but does nothing
    launcherOf(w2).click();
    const end2 = await waitFor(() => idle(w2) && statusText(w2), 70000, 'run end');
    check('L2 "next page didn\'t load" is shown as a notice', /next page of orders didn't load/.test(toastText(w2)), `${toastText(w2)} | ${end2}`);
  }

  // L3: over 30 days old and Amazon said no yesterday → still asked today, sent if Amazon now accepts
  {
    const y = localDay(daysAgo(1));
    const store = S4();
    store.statuses = { [id(1101)]: { status: 'notEligible', detail: 'Outside', checkedDay: y, verifiedDay: y, checkedAt: Date.now() - 86400000, firstIneligibleDay: y } };
    const site = new Site({ [id(1101)]: { age: 31, transit: 8, status: 'delivered', amazon: 'eligible' } });
    site.getMode = 'json';
    const env = new Env(site, { store });
    const w = await ready(env, env.openList(), 1);
    await waitFor(() => st(env, id(1101)).verifiedDay === localDay(), 8000, 'lookup').catch(() => {});
    check('L3 not written off after one "no": looked up again and ready', st(env, id(1101)).status === 'eligible' && label(w, id(1101)) === 'Request review', `${st(env, id(1101)).status} ${label(w, id(1101))}`);
  }

  // L4: "Needs a look" + Amazon still accepts one on the same day → left for a person, asked again tomorrow
  {
    const store = S4();
    store.statuses = { [id(1111)]: { status: 'unknown', detail: 'x', checkedDay: localDay(), checkedAt: Date.now() } };
    const site = new Site({ [id(1111)]: { age: 12, amazon: 'eligible' } });
    site.getMode = 'json';
    const env = new Env(site, { store });
    const w = await ready(env, env.openList(), 1);
    await waitFor(() => st(env, id(1111)).lookedAt, 6000, 'looked').catch(() => {});
    const gets = (env.gets || {})[id(1111)];
    await ready(env, env.openList(), 1);
    await sleep(2500);
    check('L4 same-day "Needs a look" stays, and isn\'t asked about again within 10 minutes', st(env, id(1111)).status === 'unknown' && label(w, id(1111)) === 'Needs a look' && gets === 1 && env.gets[id(1111)] === 1, `${st(env, id(1111)).status} gets=${env.gets && env.gets[id(1111)]}`);
  }

  // Returns found on an earlier attempt remain exclusions, even if another
  // layout has a longer or apparently complete list.
  for (const complete of [true, false]) {
    const x = id(1201), y = id(1202);
    const site = new Site({ [x]: { age: 12 }, [y]: { age: 12 } });
    site.getMode = 'json';
    site.newReturns = () => ({ html: `<h1>Total Returns: 2</h1><p>${x}</p>` });
    site.classicReturns = () => ({ html: `<h1>Total Returns: ${complete ? 1 : 2}</h1><p>${y}</p>` });
    const env = new Env(site);
    const w = await ready(env, env.openList(), 2);
    await sendAll(w);
    check(`Returns union with ${complete ? 'complete' : 'partial'} fallback`, !env.posts && [x, y].every((k) => st(env, k).status === 'skippedReturn'));
    w.close();
  }

  async function diagnostic(w) {
    launcherOf(w).dispatchEvent(new w.MouseEvent('click', { bubbles: true, altKey: true }));
    const field = w.document.querySelector('#nudge-diag textarea');
    await waitFor(() => idle(w) && field.value, 10000, 'diagnostic');
    w.document.querySelector('#nudge-diag [data-close]').click();
    return field.value;
  }

  {
    const x = id(1203);
    const site = new Site({ [x]: { age: 12 } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    await waitFor(() => st(env, x).status === 'eligible');
    site.returns = [x];
    const report = await diagnostic(w);
    site.returns = [];
    await sendAll(w);
    check('Diagnostic return overrides earlier empty cache', report.includes('Orders on this page with a return or refund: 1') && st(env, x).status === 'skippedReturn' && !env.posts);
    w.close();
  }

  // A challenge during a control change must not be treated as an ordinary
  // partial read, even if the next attempt would succeed.
  for (const control of ['size', 'basis', 'range']) {
    const site = new Site({ [id(1204)]: { age: 12 } });
    site.getMode = 'json';
    const challenge = (w) => {
      w.document.body.innerHTML = control === 'basis' ? '<input type="password">' : '<p>Enter the characters you see</p>';
    };
    if (control === 'size') {
      site.newReturns = () => ({
        html: `<h1>Total Returns: 20</h1><p>${id(1205)}</p><select><option>10</option><option>50</option></select>`,
        script: (w) => w.document.querySelector('select').addEventListener('change', () => challenge(w)),
      });
    } else {
      site.fbaVia = 'link';
      site.fbaPage = () => ({
        html: '<h1>Manage FBA returns</h1><p>0 items</p>' + (control === 'basis'
          ? '<select><option>Customer refunded date</option><option>Return authorized date</option></select>'
          : '<label><input type="radio">Last year</label>'),
        script: (w) => w.document.querySelector('input,select').addEventListener('change', () => {
          challenge(w);
          setTimeout(() => { if (w.document) w.document.body.innerHTML = '<p>0 items</p>'; }, 80);
        }),
      });
    }
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check(`Challenge on returns ${control} stops before sending`, /Stopped.*(?:CAPTCHA|sign in)/.test(end) && !env.posts, end);
    w.close();
  }

  {
    const x = id(1206);
    const site = new Site({ [x]: { age: 12 } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const load = env.frameLoad.bind(env);
    env.frameLoad = async (...args) => {
      w.document.body.insertAdjacentHTML('afterbegin', '<div role="tab" aria-selected="true">Canceled</div>');
      return load(...args);
    };
    launcherOf(w).click();
    await waitFor(() => toastText(w), 6000, 'batch outcome after tab change');
    check('Canceled while checking returns prevents the pending send', /Stopped/.test(toastText(w)) && !env.posts && !env.store.currentJob, toastText(w));
    w.close();
  }

  {
    const x = id(1207), y = id(1208);
    const site = new Site({ [x]: { age: 12 }, [y]: { age: 15, channel: 'Amazon.ca' } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 2);
    const api = env.api.bind(env);
    env.api = async (url, options) => {
      if (options.method === 'POST' && url.includes(x)) btnOf(w, y).closest('tr').remove();
      return api(url, options);
    };
    const end = await sendAll(w);
    check('A disappearing Canadian row stops the batch without a US retry', env.sends[x] && !env.posts[y] && /Stopped/.test(end), end);
    w.close();
  }

  for (const method of ['frame', 'tab']) {
    const x = id(1214);
    const site = new Site({ [x]: { age: 12, channel: 'Amazon.ca', req: 'js' } });
    site.getMode = 'json';
    const env = new Env(site, { store: S4({ method: 'page', frameBlocked: method === 'tab', switchedDay: localDay() }) });
    const w = await ready(env, env.openList(), 1);
    let opened = false;
    env.onReviewPage = () => {
      opened = true;
      btnOf(w, x).closest('tr').remove();
    };
    launcherOf(w).click();
    await waitFor(() => toastText(w), 8000, 'fallback outcome');
    check(`Row removed before Yes in ${method} stops the send`, opened && !env.yesClicks[x] && !env.store.currentJob && /Stopped/.test(toastText(w)), toastText(w));
    w.close();
  }

  // Positive control for the context check. In the text-only layout our
  // pill lives inside the same table cell as the order number.
  {
    const x = id(1215);
    const site = new Site({ [x]: { age: 12 } }, 'tdtext');
    site.getMode = 'json';
    const env = new Env(site, { store: S4({ method: 'page', frameBlocked: true, switchedDay: localDay() }) });
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check('Background tab can confirm an unchanged plain-text order', env.bgTabs === 1 && env.yesClicks[x] === 1 && st(env, x).status === 'sent', end);
    w.close();
  }

  for (const phase of ['headers', 'body']) {
    const x = id(1209);
    const site = new Site({ [x]: { age: 12 } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const timer = w.setTimeout.bind(w);
    w.setTimeout = (fn, ms, ...args) => timer(fn, ms === 20000 ? 100 : ms, ...args);
    const api = env.api.bind(env);
    let attempts = 0;
    env.api = async (url, options) => {
      if (options.method !== 'POST') return api(url, options);
      attempts++;
      if (phase === 'headers') {
        await sleep(450);
        return api(url, options);
      }
      return { type: 'basic', status: 200, json: () => new Promise(() => {}) };
    };
    launcherOf(w).click();
    await waitFor(() => attempts, 4000, 'quick send');
    await sleep(800);
    check(`POST stalled at ${phase}: bounded wait, no second attempt`, idle(w) && !env.store.currentJob && st(env, x).status === 'unknown' && attempts === 1 && !env.visits[x] && !env.yesClicks[x], st(env, x).status);
    w.close();
  }

  {
    const x = id(1210), y = id(1211);
    const site = new Site({ [x]: { age: 35, transit: 4 }, [y]: { age: 36, transit: 10 } });
    site.getMode = 'json';
    site.pageSize = 1;
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check('Later delivery on an older order is still checked on page 2', env.listPages === 1 && env.sends[y] && !env.sends[x], end);
    w.close();
  }

  for (const failure of ['sign-in', 'unreadable', 'returns']) {
    const site = new Site({ [id(1212)]: { age: 12 } });
    site.getMode = 'json';
    if (failure === 'returns') site.returnsLayout = 'captcha';
    const env = new Env(site);
    if (failure === 'sign-in') env.api = async () => ({ type: 'opaqueredirect', status: 0 });
    if (failure === 'unreadable') site.getMode = 'none';
    const w = await ready(env, env.openList(), 1);
    const report = await diagnostic(w);
    check(`Diagnostic distinguishes ${failure} from agreement`, /incomplete/i.test(report) && !report.includes('All labels agree') && !env.posts && (failure !== 'returns' || !env.gets));
    w.close();
  }

  for (const fba of [false, true]) {
    const x = id(1213);
    const site = new Site({ [x]: { age: 12 } });
    site.getMode = 'json';
    if (fba) {
      site.fbaVia = 'link';
      site.fbaPage = () => ({ html: '<p>Loading…</p>' });
    } else site.frameBlocked = true;
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    await tap(env, w, x);
    check(`Single send warns about unreadable ${fba ? 'FBA' : 'seller'} returns`, env.posts[x] === 1 && toastText(w).includes('Review requested') && toastText(w).includes(fba ? "Manage FBA returns couldn't" : "Manage Returns couldn't"), toastText(w));
    check('Single-order incomplete returns check uses an amber warning', toastOf(w).dataset.tone === 'warn' && toastText(w).includes('Returns check incomplete'));
    w.close();
  }

  // jsdom has no layout engine. Supply the two measured rectangles explicitly.
  {
    const x = id(1301);
    const env = new Env(new Site({ [x]: { age: 2, amazon: 'notEligible' } }));
    const w = await ready(env, env.openList(), 1);
    // Pills appear during the first scan, before init installs scroll and Escape listeners.
    await w.__ordersReady;
    const pill = btnOf(w, x);
    pill.getBoundingClientRect = () => ({ top: 700, bottom: 722, left: 900, width: 110 });
    pill.click();
    const pop = popOf(w);
    Object.defineProperties(pop, { offsetHeight: { value: 116 }, offsetWidth: { value: 286 } });
    w.dispatchEvent(new w.Event('scroll'));
    check('Popup fits above a lower-right order', pop.dataset.side === 'above' && parseFloat(pop.style.top) + 116 < 700 && parseFloat(pop.style.left) + 286 < w.innerWidth);
    check('Popup explains the action without sending', pop.querySelector('.nudge-pop-action').textContent === 'Check & request review' && !env.posts);
    pill.getBoundingClientRect = () => ({ top: 10, bottom: 32, left: 5, width: 110 });
    w.dispatchEvent(new w.Event('scroll'));
    check('Popup moves below a top row and stays on screen', pop.dataset.side === 'below' && parseFloat(pop.style.top) > 32 && parseFloat(pop.style.left) >= 8);
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
    check('Escape dismisses the popup', !popVisible(w));
    w.close();
  }

  // Stop while the returns lists are being read: that order isn't sent
  {
    const x = id(1401);
    const site = new Site({ [x]: { age: 12 } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const load = env.frameLoad.bind(env);
    env.frameLoad = async (...args) => {
      await sleep(300);
      return load(...args);
    };
    launcherOf(w).click();
    await waitFor(() => launcherText(w) === 'Checking returns… · Stop', 5000, 'returns check');
    launcherOf(w).click();
    await waitFor(() => idle(w) && toastText(w), 8000, 'stopped');
    check('Stop during the returns check sends nothing', !env.posts && !env.store.currentJob && st(env, x).status === 'eligible' && toastText(w) === 'Stopped.', toastText(w));
    w.close();
  }

  // A hidden tab can wake up after the next-page deadline, with the new orders already there
  {
    const site = new Site({ [id(1411)]: { age: 12 }, [id(1412)]: { age: 13 } });
    site.getMode = 'json';
    site.pageSize = 1;
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    w.document.querySelector('.a-last a').addEventListener('click', () => {
      w.setTimeout(() => {
        const now = w.Date.now;
        w.Date.now = () => now() + 60000;
        const api = env.api.bind(env);
        env.api = (url, options) => {
          w.Date.now = now; // the page is in use: back to the background's clock
          return api(url, options);
        };
      }, 10);
    });
    const end = await sendAll(w);
    check('A late wake-up on the next page does not end the run', env.sends[id(1411)] && env.sends[id(1412)] && end === 'Done. Sent 2 across 2 pages.', end);
    w.close();
  }

  // Orders over 45 days old stay open while their deliver-by date allows it
  {
    const slow = id(1421), future = id(1422), past = id(1423), written = id(1424), later = id(1425);
    const store = S4();
    const first = localDay(daysAgo(36));
    store.statuses = {
      [future]: { status: 'notEligible', checkedDay: localDay(daysAgo(1)), checkedAt: Date.now() - 86400000, firstIneligibleDay: first },
      [written]: { status: 'closed', checkedDay: localDay(daysAgo(1)), checkedAt: Date.now() - 86400000, firstIneligibleDay: first, closesOn: localDay(daysAgo(-20)) },
    };
    const site = new Site({
      [slow]: { age: 47, transit: 37 },
      [future]: { age: 47, transit: 49, amazon: 'notEligible' },
      [written]: { age: 47, transit: 37 },
      [past]: { age: 47, transit: 4 },
      [later]: { age: 46, transit: 36 },
    });
    site.getMode = 'json';
    const env = new Env(site, { store });
    const w = await ready(env, env.openList(), 5);
    const end = await sendAll(w);
    check('Slow deliveries over 45 days old are asked about and sent', env.sends[slow] && env.sends[later] && !(env.gets || {})[past] && label(w, past) === '⊘ Past 30 days', end);
    check('A slow delivery is not closed before its window opens', st(env, future).status === 'notEligible' && /^Opens ~/.test(label(w, future)), label(w, future));
    check('A slow delivery an earlier version gave up on is asked about again', env.sends[written] === 1);
    w.close();
  }
  {
    const site = new Site({ [id(1431)]: { age: 46, transit: 36 }, [id(1432)]: { age: 47, transit: 37 }, [id(1433)]: { age: 48 }, [id(1434)]: { age: 49, transit: 37 } });
    site.getMode = 'json';
    site.pageSize = 1;
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const end = await sendAll(w);
    check('Pages go on past 45 days while orders are still open, then stop', env.listPages === 2 && env.sends[id(1431)] && env.sends[id(1432)], end);
    w.close();
  }

  // The run summary stays until it's closed or another run starts
  {
    const site = new Site({ [id(1441)]: { age: 12 } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    const timer = w.setTimeout.bind(w);
    w.setTimeout = (fn, ms, ...args) => timer(fn, [6000, 12000, 15000].includes(ms) ? 20 : ms, ...args);
    await sendAll(w);
    await sleep(900);
    check('Run summary stays on screen', toastText(w) === '1 review request sent', toastText(w));
    launcherOf(w).click();
    check('A new run clears the last summary', toastOf(w).hidden);
    await waitFor(() => idle(w) && toastText(w), 8000, 'second run');
    w.close();
  }

  // Orders under 5 days old can't be open, so they aren't looked up
  {
    const site = new Site({ [id(1451)]: { age: 4, amazon: 'notEligible' }, [id(1452)]: { age: 5, amazon: 'notEligible' } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 2);
    await sendAll(w);
    check('Only orders at least 5 days old are looked up', !env.gets[id(1451)] && env.gets[id(1452)] === 1, JSON.stringify(env.gets));
    w.close();
  }

  // Lookups go on by themselves after a pause, and after a closed diagnostic
  {
    const orders = {};
    for (let i = 1461; i <= 1466; i++) orders[id(i)] = { age: 12 };
    const site = new Site(orders);
    site.checkPause = 1000;
    const env = new Env(site);
    const w = await ready(env, env.openList(), 6);
    const total = () => Object.values(env.gets || {}).reduce((a, b) => a + b, 0);
    await waitFor(() => total() >= 5, 12000, 'five lookups');
    site.getMode = 'json';
    await waitFor(() => Object.keys(orders).every((k) => st(env, k).status === 'eligible'), 12000, 'resumed lookups').catch(() => {});
    check('Paused lookups resume by themselves', Object.keys(orders).every((k) => st(env, k).status === 'eligible'), `lookups=${total()}`);
    w.close();
  }
  {
    const x = id(1471);
    const site = new Site({ [x]: { age: 12 } });
    site.getMode = 'json';
    const env = new Env(site);
    const w = await ready(env, env.openList(), 1);
    launcherOf(w).dispatchEvent(new w.MouseEvent('click', { bubbles: true, altKey: true }));
    w.document.querySelector('#nudge-diag [data-close]').click();
    await waitFor(() => st(env, x).status === 'eligible', 9000, 'lookup').catch(() => {});
    check('Lookups resume after the diagnostic is closed early', st(env, x).status === 'eligible');
    w.close();
  }

  await sleep(300);
  console.log(`\nunhandled rejections: ${unhandled.length}${unhandled.length ? `\n${unhandled.slice(0, 5).join('\n---\n')}` : ''}`);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(2);
});
