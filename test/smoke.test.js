// Smoke tests: start the real server on a throwaway data dir and walk through the flows
// customers and admins rely on. Run with `npm test`; CI runs them on every push and PR.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PORT = 3900 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let dataDir;
const BOT_SECRET = 'test-bot-secret-0123456789';

// A stand-in for the YooKassa API: creates payments and reports whatever status the test sets.
const http = require('node:http');
const fakeYk = { payments: {}, requests: [], indexnow: [], port: 0 }; // also stands in for IndexNow
const ykServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    if (req.url === '/indexnow') { fakeYk.indexnow.push(JSON.parse(body)); res.writeHead(202); return res.end(); }
    fakeYk.requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, key: req.headers['idempotence-key'], body });
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Basic ' + Buffer.from('shop-1:secret-1').toString('base64')) return send(401, { description: 'bad auth' });
    if (req.method === 'POST' && req.url === '/payments') {
      const b = JSON.parse(body);
      const id = 'pay-' + String(Object.keys(fakeYk.payments).length + 1).padStart(4, '0') + '-abcdef';
      fakeYk.payments[id] = { id, status: 'pending', amount: b.amount, metadata: b.metadata, confirmation: { type: 'redirect', confirmation_url: 'https://yoomoney.example/checkout?id=' + id } };
      return send(200, fakeYk.payments[id]);
    }
    const m = req.url.match(/^\/payments\/(.+)$/);
    if (req.method === 'GET' && m && fakeYk.payments[m[1]]) return send(200, fakeYk.payments[m[1]]);
    send(404, { description: 'not found' });
  });
});

// Minimal cookie-keeping client: one per "browser".
function client() {
  let cookie = '';
  return async function request(url, { method = 'GET', body, form } = {}) {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(BASE + url, { method, headers, body: payload, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json()
      : type.includes('zip') ? Buffer.from(await res.arrayBuffer())
      : await res.text();
    return { status: res.status, data, headers: res.headers };
  };
}

// The factory admin password has to be replaced on first login; later logins use the new one.
const ADMIN_PASSWORD = 'test-admin-pass-1';
async function adminClient() {
  const admin = client();
  let r = await admin('/admin/login', { method: 'POST', body: { username: 'admin', password: ADMIN_PASSWORD } });
  if (r.status === 401) {
    r = await admin('/admin/login', { method: 'POST', body: { username: 'admin', password: 'changeme123' } });
    assert.equal(r.status, 200);
    assert.equal((await admin('/api/admin/admins/admin/password', { method: 'PUT', body: { password: ADMIN_PASSWORD } })).status, 200);
  }
  return admin;
}

before(async () => {
  await new Promise(r => ykServer.listen(0, '127.0.0.1', r));
  fakeYk.port = ykServer.address().port;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twoboots-test-'));
  const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, SESSION_SECRET: 'test-secret', BOTORDER_SECRET: BOT_SECRET, NODE_ENV: 'test',
    // every test order comes from 127.0.0.1; the per-customer limit is still the real one
    ORDERS_PER_IP_15MIN: '1000',
    YOOKASSA_SHOP_ID: 'shop-1', YOOKASSA_SECRET_KEY: 'secret-1', YOOKASSA_API_URL: `http://127.0.0.1:${fakeYk.port}`,
    INDEXNOW_ENDPOINTS: `http://127.0.0.1:${fakeYk.port}/indexnow`, INDEXNOW_DELAY_MS: '300' };
  for (const k of ['SMTP_HOST', 'BOTORDER_URL', 'TELEGRAM_BOT_TOKEN', 'WHATSAPP_CALLMEBOT_APIKEY']) delete env[k];
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(BASE + '/robots.txt')).ok) return; } catch (e) { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server did not start:\n' + log);
});

after(async () => {
  if (server && server.exitCode === null) {
    // the server saves its visitor counter on shutdown — let it finish before removing the dir
    const exited = new Promise(r => server.once('exit', r));
    server.kill();
    await exited;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  ykServer.close();
});

test('inline scripts in the pages parse', () => {
  for (const file of ['index.html', 'admin.html']) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    assert.ok(scripts.length > 0, `${file} has inline scripts`);
    scripts.forEach(code => new Function(code)); // throws on a syntax error
  }
});

test('pages render with per-page SEO and real 404s', async () => {
  const req = client();
  const home = await req('/');
  assert.equal(home.status, 200);
  assert.match(home.data, /<title>Two Boots — экипировка для фигурного катания<\/title>/);
  const product = await req('/product/dry-glide');
  assert.equal(product.status, 200);
  assert.match(product.data, /<title>Чехлы-сушилки Dry Glide — Two Boots<\/title>/);
  const ld = JSON.parse(product.data.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1]);
  assert.equal(ld[0]['@type'], 'Product');
  for (const url of ['/catalog', '/catalog?cat=bags', '/about', '/contact', '/delivery', '/privacy', '/consent', '/account']) {
    assert.equal((await req(url)).status, 200, url);
  }
  for (const url of ['/product/nope', '/no-such-page', '/index.html']) {
    const r = await req(url);
    assert.equal(r.status, 404, url);
    assert.match(r.data, /name="robots" content="noindex"/);
  }
});

test('pages are revalidated and carry the build id the version endpoint reports', async () => {
  const req = client();
  const page = await req('/catalog');
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const build = page.data.match(/<meta name="build" content="([0-9a-f]+)">/)[1];
  assert.equal((await req('/api/version')).data.build, build);
});

test('public files are served, private files are not', async () => {
  const req = client();
  for (const url of ['/robots.txt', '/sitemap.xml', '/yml.xml', '/favicon.svg', '/colors.js', '/images/two-boots-s-black.jpg']) {
    assert.equal((await req(url)).status, 200, url);
  }
  for (const url of ['/server.js', '/package.json', '/data/seed.json', '/README.md', '/.git/config', '/admin.html']) {
    assert.equal((await req(url)).status, 404, url);
  }
  const yml = (await req('/yml.xml')).data;
  assert.match(yml, /^<\?xml/);
  assert.ok((yml.match(/<offer /g) || []).length > 10);
});

test('health check reports the store', async () => {
  const { status, data } = await client()('/health');
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.ok(data.products >= 19);
});

test('catalog API lists visible products', async () => {
  const { status, data } = await client()('/api/data');
  assert.equal(status, 200);
  assert.ok(Object.keys(data.categories).length >= 4);
  assert.ok(data.products.length >= 19);
});

test('customer: register, order with delivery, see it, cancel it', async () => {
  const req = client();
  const noConsent = await req('/api/register', { method: 'POST', body: { name: 'Тест', email: 'buyer@test.ru', password: 'secret1', phone: '+7 900 401-27-01' } });
  assert.equal(noConsent.status, 400);
  const reg = await req('/api/register', { method: 'POST', body: { name: 'Тест', email: 'buyer@test.ru', password: 'secret1', phone: '+7 900 401-27-01', consent: true } });
  assert.equal(reg.status, 200);

  const noSize = await req('/api/orders', { method: 'POST', body: { items: [{ id: 'street-guard', qty: 1 }], delivery: 'pickup' } });
  assert.equal(noSize.status, 400, 'a product with size options needs a size');
  const noDelivery = await req('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }], city: 'Казань', address: 'ул. Баумана 1' } });
  assert.equal(noDelivery.status, 400);
  assert.equal(noDelivery.data.error, 'Выберите способ доставки');

  const order = await req('/api/orders', { method: 'POST', body: {
    items: [{ id: 'dry-glide', qty: 2, price: 1 }, { id: 'street-guard', qty: 1, size: 'M' }],
    delivery: 'cdek', city: 'Казань', address: 'ПВЗ, ул. Баумана 1', comment: 'после 18:00',
  } });
  assert.equal(order.status, 200, JSON.stringify(order.data));
  assert.equal(order.data.order.number, 1000, 'order numbers start at 1000');
  assert.equal(order.data.order.total, 1490 * 2 + 1290, 'server prices, client price ignored');
  assert.equal(order.data.order.items[1].size, 'M');

  const mine = await req('/api/orders');
  assert.equal(mine.data.orders.length, 1);
  const cancel = await req(`/api/orders/${order.data.order.id}/cancel`, { method: 'PATCH' });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.order.status, 'cancelled');

  await req('/api/logout', { method: 'POST' });
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'buyer@test.ru', password: 'wrong' } })).status, 401);
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'BUYER@test.ru', password: 'secret1' } })).status, 200);
});

test('quick order needs consent and gets the next number', async () => {
  const req = client();
  assert.equal((await req('/api/quick-order', { method: 'POST', body: { productId: 'grip-lace', name: 'Катя', phone: '+7 911 402-27-02' } })).status, 400);
  const r = await req('/api/quick-order', { method: 'POST', body: { productId: 'grip-lace', name: 'Катя', phone: '+7 911 402-27-02', consent: true, qty: 3 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.order.total, 390 * 3);
  assert.equal(r.data.order.quick, true);
});

test('the order bot pulls new orders with its secret, and nothing without it', async () => {
  const pull = (query, token) => fetch(`${BASE}/api/bot/orders${query}`, { headers: token ? { 'X-Webhook-Token': token } : {} });
  assert.equal((await pull('?after=0')).status, 403);
  assert.equal((await pull('?after=0', 'wrong-secret-0123456789ab')).status, 403);

  const start = await (await pull('', BOT_SECRET)).json();
  assert.deepEqual(start.orders, [], 'a fresh bot only learns the latest number');
  const r = await client()('/api/quick-order', { method: 'POST', body: { productId: 'grip-lace', name: 'Бот', phone: '+7 900 403-27-03', consent: true } });
  assert.equal(r.status, 200);

  const next = await (await pull(`?after=${start.latest}`, BOT_SECRET)).json();
  assert.equal(next.orders.length, 1);
  assert.equal(next.orders[0].number, r.data.order.number);
  assert.equal(next.orders[0].fields.name, 'Бот');
  assert.match(next.orders[0].fields['Заказ'], /в 1 клик/);
  assert.equal(next.orders[0].fields.order_number, String(next.orders[0].number), 'the bot dedupes by it');
  assert.deepEqual((await (await pull(`?after=${next.latest}`, BOT_SECRET)).json()).orders, []);
});

test('admin: the factory password must be changed before anything else', async () => {
  const admin = client();
  const login = await admin('/admin/login', { method: 'POST', body: { username: 'admin', password: 'changeme123' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.mustChangePassword, true);
  assert.equal((await admin('/admin/session')).data.mustChangePassword, true);
  assert.equal((await admin('/api/admin/orders')).status, 403);
  assert.equal((await admin('/api/admin/backup')).status, 403);
  assert.equal((await admin('/api/admin/admins/admin/password', { method: 'PUT', body: { password: 'short' } })).status, 400);
  assert.equal((await admin('/api/admin/admins/admin/password', { method: 'PUT', body: { password: 'changeme123' } })).status, 400);
  assert.equal((await admin('/api/admin/admins/admin/password', { method: 'PUT', body: { password: ADMIN_PASSWORD } })).status, 200);
  assert.equal((await admin('/api/admin/orders')).status, 200);
  assert.equal((await client()('/admin/login', { method: 'POST', body: { username: 'admin', password: 'changeme123' } })).status, 401);
});

test('visitor counter: counts people and pages, skips bots and admins, keeps no search text', async () => {
  const hit = (body, headers = {}) => fetch(BASE + '/api/hit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (iPhone) Test', ...headers }, body: JSON.stringify(body) });
  assert.equal((await hit({ path: '/', ref: 'https://yandex.ru/search/?text=чехлы' })).status, 204);
  await hit({ path: '/catalog?cat=bags&q=секрет' });
  await hit({ ping: true });
  await hit({ path: '/' }, { 'User-Agent': 'Mozilla/5.0 (compatible; YandexBot/3.0)' });
  await hit({ path: '/admin' });

  const admin = await adminClient();
  // the admin's own browsing is not counted
  assert.equal((await admin('/api/hit', { method: 'POST', body: { path: '/about' } })).status, 204);

  const v = (await admin('/api/admin/visits?days=7')).data;
  assert.equal(v.current.visitors, 1);
  assert.equal(v.current.views, 2);
  assert.deepEqual(v.sources.filter(r => r.visitors), [{ source: 'yandex', label: 'Поиск Яндекса', visitors: 1, orders: 0, revenue: 0 }]);
  assert.deepEqual(v.devices, { mobile: 1 });
  assert.ok(v.pages.some(p => p.key === '/catalog?cat=bags' && /^Каталог: /.test(p.label)));
  assert.ok(!JSON.stringify(v).includes('секрет'));
  assert.ok(v.online >= 1);
  assert.equal(v.byDay.length, 7);
  const now = (await admin('/api/admin/visitors-now')).data;
  assert.deepEqual(now.today, { visitors: 1, views: 2 });
  assert.equal((await client()('/api/admin/visits')).status, 401);
});

test('delivery: methods from the admin, price in the total, free threshold, tracking number', async () => {
  const pub = (await client()('/api/data')).data.deliveryMethods;
  assert.deepEqual(pub.map(m => m.id), ['cdek', 'cdek-door', 'post', 'yandex', 'ozon', 'wb', 'avito', 'courier', 'pickup']);
  assert.ok(!('enabled' in pub[0]));
  const startCourier = pub.find(m => m.id === 'courier');
  assert.equal(startCourier.pricing, 'fixed', 'courier in Moscow is a fixed price');
  assert.equal(startCourier.price, 800);

  const admin = await adminClient();
  const { methods } = (await admin('/api/admin/delivery-methods')).data;
  const edited = methods.map(m => m.id === 'courier' ? { ...m, pricing: 'fixed', price: 400, freeFrom: 5000 } : m.id === 'wb' ? { ...m, enabled: false } : m);
  assert.equal((await admin('/api/admin/delivery-methods', { method: 'PUT', body: { methods: [...edited, { ...edited[0] }] } })).status, 400, 'duplicate id');
  assert.equal((await admin('/api/admin/delivery-methods', { method: 'PUT', body: { methods: [{ id: 'Bad id!' }] } })).status, 400);
  assert.equal((await admin('/api/admin/delivery-methods', { method: 'PUT', body: { methods: edited } })).status, 200);
  assert.ok(!(await client()('/api/data')).data.deliveryMethods.some(m => m.id === 'wb'), 'disabled methods are not offered');

  const req = client();
  await req('/api/register', { method: 'POST', body: { name: 'Доставка', email: 'ship@test.ru', password: 'secret1', phone: '+7 901 404-27-04', consent: true } });
  const order = body => req('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }], ...body } });
  assert.equal((await order({ delivery: 'wb', city: 'Казань', address: 'ПВЗ' })).status, 400, 'disabled method');
  assert.equal((await order({ delivery: 'ozon', city: 'Казань' })).data.error, 'Укажите адрес пункта выдачи');
  assert.equal((await order({ delivery: 'avito' })).data.error, 'Укажите город');

  const courier = await order({ delivery: 'courier', address: 'Тверская 1' });
  assert.equal(courier.status, 200, JSON.stringify(courier.data));
  assert.equal(courier.data.order.total, 1490 + 400, 'a fixed price is added to the total');
  assert.equal(courier.data.order.city, 'Москва');
  assert.equal(courier.data.order.deliveryName, 'Курьер по Москве');
  const freeCourier = await req('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 4 }], delivery: 'courier', address: 'Тверская 1' } });
  assert.equal(freeCourier.data.order.total, 1490 * 4, 'free from 5000 ₽');
  assert.equal(freeCourier.data.order.deliveryPrice, 'бесплатно');
  const third = await order({ delivery: 'pickup' });
  assert.equal(third.status, 429, 'no more than 2 orders an hour per customer');
  assert.match(third.data.error, /не больше 2 заказов в час/);
  // the same phone can't get round it with a one-click order
  assert.equal((await req('/api/quick-order', { method: 'POST', body: { productId: 'grip-lace', name: 'Д', phone: '8 (901) 404-27-04', consent: true } })).status, 429);

  const req2 = client();
  await req2('/api/register', { method: 'POST', body: { name: 'Доставка 2', email: 'ship2@test.ru', password: 'secret1', phone: '+7 901 405-27-05', consent: true } });
  const order2 = body => req2('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }], ...body } });
  const avito = await order2({ delivery: 'avito', city: 'Пермь', address: 'ignored' });
  assert.equal(avito.status, 200);
  assert.equal(avito.data.order.address, '', 'manager-arranged delivery keeps only the city');
  assert.match(avito.data.order.deliveryPrice, /при получении/);

  const cdek = await order2({ delivery: 'cdek', city: 'Казань', address: 'ПВЗ на Баумана' });
  const id = cdek.data.order.id;
  assert.equal((await admin('/api/admin/orders/' + id, { method: 'PATCH', body: { trackNumber: 'bad track!' } })).status, 400);
  const tracked = await admin('/api/admin/orders/' + id, { method: 'PATCH', body: { trackNumber: ' 1234 5678 ' } });
  assert.equal(tracked.status, 200);
  assert.equal(tracked.data.order.status, 'shipped', 'a tracking number marks the order shipped');
  assert.equal(tracked.data.order.trackUrl, 'https://www.cdek.ru/ru/tracking/?order_id=12345678');
  const mine = (await req2('/api/orders')).data.orders.find(o => o.id === id);
  assert.equal(mine.trackNumber, '12345678');

  const stats = (await admin('/api/admin/stats?days=7')).data;
  assert.ok(stats.delivery['Курьер по Москве'] >= 2, 'statistics count by method name');
});

test('account cart and favorites; cart reminder only with consent, once, with a working unsubscribe link', async () => {
  const crypto = require('node:crypto');
  const optIn = client(), optOut = client();
  const reg = await optIn('/api/register', { method: 'POST', body: { name: 'Корзина', email: 'cart@test.ru', password: 'secret1', phone: '+7 902 407-27-07', consent: true, marketing: true } });
  assert.equal(reg.data.user.marketing, true);
  await optOut('/api/register', { method: 'POST', body: { name: 'Без писем', email: 'nomail@test.ru', password: 'secret1', phone: '+7 902 408-27-08', consent: true } });

  for (const c of [optIn, optOut]) {
    assert.equal((await c('/api/cart', { method: 'PUT', body: { items: [{ id: 'dry-glide', qty: 2 }, { id: 'street-guard', qty: 1, size: 'M' }] } })).status, 200);
  }
  assert.equal((await client()('/api/cart', { method: 'PUT', body: { items: [] } })).status, 401);
  assert.deepEqual((await optIn('/api/me')).data.user.cart, [{ id: 'dry-glide', qty: 2, size: null }, { id: 'street-guard', qty: 1, size: 'M' }]);

  const fav = await optIn('/api/favorites', { method: 'PUT', body: { ids: ['dry-glide', 'no-such-product', 'dry-glide'] } });
  assert.deepEqual(fav.data.favorites, ['dry-glide'], 'unknown and repeated ids are dropped');

  const run = shiftMs => fetch(BASE + '/api/test/run-reminders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shiftMs }) }).then(r => r.json());
  assert.equal((await run(0)).cart, 0, 'not before 3 hours');
  assert.equal((await run(4 * 3600 * 1000)).cart, 1, 'only the customer who agreed to reminders');
  assert.equal((await run(5 * 3600 * 1000)).cart, 0, 'never twice for the same cart');

  const me = (await optIn('/api/me')).data.user;
  const bad = await fetch(`${BASE}/unsubscribe?u=${me.id}&t=0000`);
  assert.match(await bad.text(), /недействительна/);
  const token = crypto.createHmac('sha256', 'test-secret').update('unsubscribe:' + me.id).digest('hex').slice(0, 32);
  assert.match(await (await fetch(`${BASE}/unsubscribe?u=${me.id}&t=${token}`)).text(), /Вы отписались/);
  assert.equal((await optIn('/api/me')).data.user.marketing, false);

  // a placed order clears the saved cart
  const placed = await optOut('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }], delivery: 'pickup' } });
  assert.equal(placed.status, 200, JSON.stringify(placed.data));
  assert.deepEqual((await optOut('/api/me')).data.user.cart, []);
  assert.equal((await client()('/favorites')).status, 200);
});

test('review request after shipping or completion, once; partner code report and payouts', async () => {
  const admin = await adminClient();
  assert.equal((await admin('/api/admin/promos', { method: 'POST', body: { code: 'COACH10', type: 'percent', value: 10, partner: 'Тренер Мария', commission: 15 } })).status, 200);

  const buyer = client();
  await buyer('/api/register', { method: 'POST', body: { name: 'Отзыв', email: 'review@test.ru', password: 'secret1', phone: '+7 903 409-27-09', consent: true } });
  const a = (await buyer('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 2 }], delivery: 'pickup', promoCode: 'COACH10' } })).data.order;
  const b = (await buyer('/api/orders', { method: 'POST', body: { items: [{ id: 'grip-lace', qty: 1 }], delivery: 'pickup' } })).data.order;
  assert.equal(a.promo.code, 'COACH10');

  const run = shiftMs => fetch(BASE + '/api/test/run-reminders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shiftMs }) }).then(r => r.json());
  assert.equal((await admin('/api/admin/orders/' + a.id, { method: 'PATCH', body: { status: 'completed' } })).data.order.completedAt !== undefined, true);
  await admin('/api/admin/orders/' + b.id, { method: 'PATCH', body: { status: 'shipped' } });
  assert.equal((await run(0)).reviews, 0, 'not right away');
  assert.equal((await run(3 * 86400000)).reviews, 1, '2 days after completion');
  assert.ok((await run(11 * 86400000)).reviews >= 1, '10 days after shipping');
  const flagged = (await admin('/api/admin/orders')).data.orders.filter(o => o.reviewRequestedAt).map(o => o.id);
  assert.ok(flagged.includes(a.id) && flagged.includes(b.id));
  assert.equal((await run(30 * 86400000)).reviews, 0, 'once per order');

  const report = async () => (await admin('/api/admin/partners')).data.partners.find(p => p.code === 'COACH10');
  let p = await report();
  const goods = 1490 * 2 - Math.round(1490 * 2 * 0.1);
  assert.equal(p.orders, 1);
  assert.equal(p.sales, goods);
  assert.equal(p.earned, Math.round(goods * 0.15));
  assert.equal(p.toPay, p.earned);
  assert.equal((await admin('/api/admin/promos/COACH10', { method: 'PATCH', body: { payout: p.earned } })).status, 200);
  p = await report();
  assert.equal(p.paidOut, p.earned);
  assert.equal(p.toPay, 0);
});

test('stock quantity: limits orders, goes out at 0, comes back on cancel; catalog CSV round trip; print', async () => {
  const admin = await adminClient();
  const ID = 'speedjump-orange';
  const pub = async () => (await client()('/api/data')).data.products.find(p => p.id === ID);
  assert.equal((await admin('/api/admin/products/' + ID, { method: 'PATCH', body: { quantity: 'много' } })).status, 400);
  assert.equal((await admin('/api/admin/products/' + ID, { method: 'PATCH', body: { quantity: 3 } })).status, 200);
  assert.equal((await pub()).left, 3);
  assert.ok(!('quantity' in await pub()), 'exact stock stays private');

  const quick = (qty, phone) => client()('/api/quick-order', { method: 'POST', body: { productId: ID, qty, name: 'Склад', phone, consent: true } });
  const tooMany = await quick(4, '+7 904 410-27-10');
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.data.error, /осталось только 3/);
  const first = await quick(2, '+7 904 411-27-11');
  assert.equal(first.status, 200);
  assert.equal((await pub()).left, 1);
  assert.equal((await quick(1, '+7 904 412-27-12')).status, 200);
  assert.equal((await pub()).stock, 'out', 'sold out at 0');
  assert.equal((await quick(1, '+7 904 413-27-13')).status, 400);

  assert.equal((await admin('/api/admin/orders/' + first.data.order.id, { method: 'PATCH', body: { status: 'cancelled' } })).status, 200);
  const back = await pub();
  assert.equal(back.left, 2, 'a cancelled order gives its items back');
  assert.ok(!back.stock);

  // export → edit in "Excel" (Windows-1251, commas) → check → apply
  const csv = await fetch(BASE + '/api/admin/products/export.csv', { headers: { cookie: '' } });
  assert.equal(csv.status, 401);
  const exp = await admin('/api/admin/products/export.csv');
  assert.match(exp.headers.get('content-type'), /text\/csv/);
  assert.ok(exp.data.startsWith('"ID";"Название";"Категория";"Цена"'), exp.data.slice(0, 60)); // fetch's text() drops the BOM
  const cp1251 = str => Buffer.from([...str].map(ch => {
    const c = ch.charCodeAt(0);
    if (c < 128) return c;
    if (c >= 0x410 && c <= 0x44f) return c - 0x410 + 0xc0;
    return c === 0x401 ? 0xa8 : c === 0x451 ? 0xb8 : 0x3f;
  }));
  const file = cp1251(`ID,Название,Цена,"Скидка, %",Остаток,Наличие,Скрыт\r\n${ID},Скакалка,999,"10",5,в наличии,нет\r\nno-such-id,Что-то,1,0,,в наличии,нет\r\n`);
  const upload = async dry => {
    const fd = new FormData();
    fd.append('file', new Blob([file], { type: 'text/csv' }), 'catalog.csv');
    return admin('/api/admin/products/import' + (dry ? '?dryRun=1' : ''), { method: 'POST', form: fd });
  };
  const check = await upload(true);
  assert.equal(check.status, 200, JSON.stringify(check.data));
  assert.equal(check.data.changes.length, 1);
  assert.match(check.data.changes[0].changes.join('; '), /цена \d+ → 999/);
  assert.equal(check.data.errors.length, 1, 'unknown ID is reported, not created');
  assert.notEqual((await pub()).price, 999, 'a check changes nothing');
  assert.equal((await upload(false)).status, 200);
  const after = await pub();
  assert.equal(after.price, 999);
  assert.equal(after.discountPercent, 10);
  assert.equal(after.left, 5);

  const print = await admin('/admin/orders/' + first.data.order.id + '/print');
  assert.equal(print.status, 200);
  assert.match(print.data, /Заказ №\d+/);
  assert.match(print.data, /Склад/);

  // delivery note: seller details from the settings, total in words, lines to sign
  assert.equal((await fetch(BASE + '/admin/orders/' + first.data.order.id + '/invoice')).status, 401);
  assert.equal((await admin('/api/admin/seller', { method: 'PUT', body: { inn: '12345' } })).status, 400);
  const seller = await admin('/api/admin/seller', { method: 'PUT', body: { name: 'ИП Тестов <Т.Т.>', inn: '771234567890', ogrn: '312774600000012', address: 'г. Москва' } });
  assert.equal(seller.status, 200, JSON.stringify(seller.data));
  const note = await admin('/admin/orders/' + first.data.order.id + '/invoice');
  assert.equal(note.status, 200);
  assert.match(note.data, new RegExp(`Накладная № ${first.data.order.number} от \\d\\d\\.\\d\\d\\.\\d{4}`));
  assert.match(note.data, /ИП Тестов &lt;Т\.Т\.&gt;, ИНН 771234567890, ОГРНИП 312774600000012/);
  assert.match(note.data, /Одна тысяча триста рублей 00 копеек/);
  assert.match(note.data, /Отпустил[\s\S]*Получил/);
  assert.equal((await admin('/admin/orders/' + first.data.order.id + '/invoice?copies=2')).data.split('<section class="note">').length - 1, 2);
});

test('gift certificates: buy without delivery, issue once, pay in parts, refund on cancel', async () => {
  const admin = await adminClient();
  const giver = client();
  await giver('/api/register', { method: 'POST', body: { name: 'Даритель', email: 'giver@test.ru', password: 'secret1', phone: '+7 905 414-27-14', consent: true } });
  assert.equal((await giver('/api/orders', { method: 'POST', body: { items: [{ id: 'gift-1234', qty: 1 }] } })).status, 400, 'only the offered amounts');
  assert.match((await giver('/api/orders', { method: 'POST', body: { items: [{ id: 'gift-3000', qty: 1 }], promoCode: 'TEST10' } })).data.error, /не действуют на подарочные/);
  const bought = await giver('/api/orders', { method: 'POST', body: { items: [{ id: 'gift-3000', qty: 1 }], comment: 'для Маши' } });
  assert.equal(bought.status, 200, JSON.stringify(bought.data));
  assert.equal(bought.data.order.total, 3000);
  assert.equal(bought.data.order.delivery, '', 'no delivery for a certificate');

  const issued = await admin('/api/admin/orders/' + bought.data.order.id + '/issue-gifts', { method: 'POST' });
  assert.equal(issued.status, 200);
  const code = issued.data.order.giftCodes[0].code;
  assert.match(code, /^TB-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal((await admin('/api/admin/orders/' + bought.data.order.id + '/issue-gifts', { method: 'POST' })).status, 400, 'issued once');
  assert.equal((await giver('/api/orders')).data.orders[0].giftCodes[0].code, code, 'the buyer sees the code in the account');

  const check = await client()('/api/gift/check', { method: 'POST', body: { code: code.toLowerCase().replace(/-/g, ' ') } });
  assert.equal(check.data.balance, 3000);

  const friend = client();
  await friend('/api/register', { method: 'POST', body: { name: 'Маша', email: 'masha@test.ru', password: 'secret1', phone: '+7 905 415-27-15', consent: true } });
  const spend = await friend('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }, { id: 'gift-1000', qty: 1 }], delivery: 'pickup', giftCode: code } });
  assert.equal(spend.status, 200, JSON.stringify(spend.data));
  assert.equal(spend.data.order.giftCard.amount, 1490, 'pays the goods, not the certificate in the same cart');
  assert.equal(spend.data.order.total, 1000);
  assert.equal((await client()('/api/gift/check', { method: 'POST', body: { code } })).data.balance, 1510);

  assert.equal((await friend(`/api/orders/${spend.data.order.id}/cancel`, { method: 'PATCH' })).status, 200);
  assert.equal((await client()('/api/gift/check', { method: 'POST', body: { code } })).data.balance, 3000, 'cancelling gives the money back');

  const manual = await admin('/api/admin/gift-cards', { method: 'POST', body: { amount: 500, note: 'розыгрыш' } });
  assert.equal(manual.data.giftCard.balance, 500);
  await admin('/api/admin/gift-cards/' + manual.data.giftCard.code, { method: 'PATCH', body: { active: false } });
  assert.match((await client()('/api/gift/check', { method: 'POST', body: { code: manual.data.giftCard.code } })).data.error, /отключён/);
  assert.equal((await client()('/gift')).status, 200);

  // a batch of printed certificates: single-use, valid from a minimum order
  assert.equal((await admin('/api/admin/gift-cards/batch', { method: 'POST', body: { count: 0, amount: 500 } })).status, 400);
  const batch = await admin('/api/admin/gift-cards/batch', { method: 'POST', body: { count: 3, amount: 500, minOrder: 2000, singleUse: true } });
  assert.equal(batch.status, 200, JSON.stringify(batch.data));
  const [c1, c2] = batch.data.giftCards;
  assert.equal(new Set(batch.data.giftCards.map(g => g.code)).size, 3, 'every certificate has its own code');
  assert.deepEqual(batch.data.giftCards.map(g => g.batchNo), [1, 2, 3]);
  assert.deepEqual((await client()('/api/gift/check', { method: 'POST', body: { code: c1.code } })).data,
    { code: c1.code, balance: 500, expiresAt: c1.expiresAt, minOrder: 2000, singleUse: true });
  const small = await friend('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }], delivery: 'pickup', giftCode: c1.code } });
  assert.equal(small.status, 400);
  assert.match(small.data.error, /от 2.000 ₽ — добавьте товаров ещё на 510 ₽/);
  const big = await friend('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 2 }], delivery: 'pickup', giftCode: c1.code } });
  assert.equal(big.status, 200, JSON.stringify(big.data));
  assert.equal(big.data.order.giftCard.amount, 500);
  assert.equal(big.data.order.total, 2980 - 500);
  assert.match((await client()('/api/gift/check', { method: 'POST', body: { code: c1.code } })).data.error, /уже использован/, 'single use');

  // single-use and bigger than the order: the rest is spent too, and comes back with a cancel
  const wide = await admin('/api/admin/gift-cards/batch', { method: 'POST', body: { count: 1, amount: 5000, singleUse: true } });
  const w = wide.data.giftCards[0];
  const part = await giver('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 2 }], delivery: 'pickup', giftCode: w.code } });
  assert.equal(part.status, 200, JSON.stringify(part.data));
  assert.equal(part.data.order.giftCard.amount, 2980);
  assert.equal(part.data.order.total, 0);
  assert.match((await client()('/api/gift/check', { method: 'POST', body: { code: w.code } })).data.error, /уже использован/);
  assert.equal((await giver(`/api/orders/${part.data.order.id}/cancel`, { method: 'PATCH' })).status, 200);
  assert.equal((await client()('/api/gift/check', { method: 'POST', body: { code: w.code } })).data.balance, 5000, 'cancelling returns all of it');

  // printing: one A4 page per certificate, with its code, number and terms
  assert.equal((await fetch(BASE + '/admin/gift-cards/print?batch=' + batch.data.batch)).status, 401);
  const sheet = await admin('/admin/gift-cards/print?batch=' + batch.data.batch);
  assert.equal(sheet.status, 200);
  assert.equal(sheet.data.split('<div class="sheet">').length - 1, 3);
  assert.ok(batch.data.giftCards.every(g => sheet.data.includes(g.code)));
  assert.match(sheet.data, /№ 01[\s\S]*№ 02[\s\S]*№ 03/);
  assert.match(sheet.data, /Действует при заказе от <b>2 000 ₽<\/b>/);
  assert.match(sheet.data, /Одноразовый/);
  assert.equal((await admin('/admin/gift-cards/print?codes=' + c2.code)).data.split('<div class="sheet">').length - 1, 1);
  assert.equal((await fetch(BASE + '/images/certificate-suitcases.png')).status, 200);
  assert.match(sheet.data, /Скачать PDF/);
  for (const m of sheet.data.matchAll(/<script src="(\/vendor\/[^"]+)"/g)) assert.equal((await fetch(BASE + m[1])).status, 200, m[1] + ' is served from the site, not a CDN');
  // the codes as a table for a print shop
  assert.equal((await fetch(BASE + '/admin/gift-cards/export.csv?batch=' + batch.data.batch)).status, 401);
  const csv = await admin('/admin/gift-cards/export.csv?batch=' + batch.data.batch);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /sertifikaty-500-3sht-kody\.csv/);
  const lines = csv.data.trim().split('\r\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[1], `"1";"${batch.data.giftCards[0].code}";"500";"2000";"да";"${batch.data.giftCards[0].expiresAt.split('-').reverse().join('.')}"`);
});

test('category texts and FAQ: shown, pre-rendered with FAQPage markup, editable', async () => {
  const data = (await client()('/api/data')).data;
  assert.match(data.categoryContent.blades.html, /<b>Жёсткие/);
  assert.ok(data.categoryContent.blades.faq.length >= 3);
  const page = await client()('/catalog?cat=blades');
  assert.match(page.data, /"@type":"FAQPage"/);
  assert.match(page.data, /<main id="app"><section class="block"><div class="wrap doc-page"><h1>Чехлы для лезвий<\/h1>/);
  assert.match(page.data, /<meta name="description" content="Чехлы для лезвий фигурных коньков нужны двух видов/);

  const admin = await adminClient();
  assert.equal((await admin('/api/admin/category-content/nope', { method: 'PUT', body: { text: 'x' } })).status, 404);
  const saved = await admin('/api/admin/category-content/ropes', { method: 'PUT', body: { text: 'Новый текст <script>', faq: [{ q: 'Вопрос?', a: 'Ответ.' }, { q: '', a: 'без вопроса' }] } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.content.faq.length, 1, 'empty questions are dropped');
  const ropes = (await client()('/api/data')).data.categoryContent.ropes;
  assert.match(ropes.html, /Новый текст &lt;script&gt;/);
});

test('online payment: redirect to YooKassa, paid only when YooKassa says so, certificates issued', async () => {
  assert.equal((await client()('/api/data')).data.payments.online, true);
  const buyer = client();
  await buyer('/api/register', { method: 'POST', body: { name: 'Оплата', email: 'pay@test.ru', password: 'secret1', phone: '+7 906 416-27-16', consent: true } });
  const placed = await buyer('/api/orders', { method: 'POST', body: { items: [{ id: 'dry-glide', qty: 1 }], delivery: 'pickup', payOnline: true } });
  assert.equal(placed.status, 200, JSON.stringify(placed.data));
  assert.match(placed.data.paymentUrl, /^https:\/\/yoomoney\.example\/checkout/);
  const created = fakeYk.requests.find(r => r.method === 'POST');
  assert.ok(created.key, 'idempotence key sent');
  assert.equal(JSON.parse(created.body).amount.value, '1490.00');
  const id = placed.data.order.id;
  const payId = Object.values(fakeYk.payments).find(p => p.metadata.orderId === id).id;

  const hook = paymentId => fetch(BASE + '/api/payments/yookassa', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'payment.succeeded', object: { id: paymentId, status: 'succeeded' } }) });
  const state = async () => (await buyer('/api/orders/' + id + '/payment')).data;
  // a notification is only a hint: YooKassa still says "pending", so nothing is paid
  assert.equal((await hook(payId)).status, 200);
  assert.equal((await hook('forged-payment-0001')).status, 200);
  assert.equal((await state()).paid, false);

  fakeYk.payments[payId].status = 'succeeded';
  await hook(payId);
  let paid = false;
  for (let i = 0; i < 20 && !paid; i++) { await new Promise(r => setTimeout(r, 50)); paid = (await buyer('/api/orders')).data.orders.find(o => o.id === id).paidAt !== undefined; }
  assert.ok(paid, 'the webhook marked it paid');
  const s = await state();
  assert.equal(s.order.status, 'processing');
  assert.equal(s.order.paidAmount, 1490);
  assert.equal((await buyer(`/api/orders/${id}/cancel`, { method: 'PATCH' })).status, 400, 'a paid order is cancelled by the manager');
  assert.equal((await buyer(`/api/orders/${id}/pay`, { method: 'POST' })).status, 400, 'already paid');

  // a certificate paid online is issued without the admin
  const gift = await buyer('/api/orders', { method: 'POST', body: { items: [{ id: 'gift-2000', qty: 1 }], payOnline: true } });
  const giftPay = Object.values(fakeYk.payments).find(p => p.metadata.orderId === gift.data.order.id);
  giftPay.status = 'succeeded';
  const after = await buyer('/api/orders/' + gift.data.order.id + '/payment');
  assert.equal(after.data.paid, true, 'checked on return from YooKassa');
  assert.equal(after.data.order.giftCodes.length, 1);
});

test('duplicating a product: hidden copy with its own photo files, stock not copied', async () => {
  const admin = await adminClient();
  // 1×1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const fd = new FormData();
  for (const [k, v] of Object.entries({ cat: 'ropes', name: 'Скакалка Тест синяя', price: '700', color: 'синий', desc: 'Описание', specs: JSON.stringify([['Трос', 'металл']]), sizes: '250 см, 280 см', quantity: '4' })) fd.append(k, v);
  fd.append('image', new Blob([png], { type: 'image/png' }), 'a.png');
  const created = await admin('/api/admin/products', { method: 'POST', form: fd });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const src = created.data;

  assert.equal((await admin('/api/admin/products/no-such/duplicate', { method: 'POST' })).status, 404);
  const dup = await admin(`/api/admin/products/${src.id}/duplicate`, { method: 'POST' });
  assert.equal(dup.status, 200);
  const copy = dup.data;
  assert.notEqual(copy.id, src.id);
  assert.equal(copy.name, 'Скакалка Тест синяя (копия)');
  assert.equal(copy.hidden, true, 'hidden until edited');
  assert.equal(copy.price, 700);
  assert.deepEqual(copy.sizes, ['250 см', '280 см']);
  assert.deepEqual(copy.specs, [['Трос', 'металл']]);
  assert.ok(!('quantity' in copy), 'stock is not copied');
  assert.ok(copy.img && copy.img !== src.img, 'its own photo file');
  assert.equal((await fetch(BASE + copy.img)).status, 200);
  const list = (await admin('/api/admin/data')).data.products.map(p => p.id);
  assert.equal(list.indexOf(copy.id), list.indexOf(src.id) + 1, 'placed right after the original');
  assert.ok(!(await client()('/api/data')).data.products.some(p => p.id === copy.id), 'not on the site yet');


  // the first save of a renamed copy gives it an address from its new name
  const fd2 = new FormData();
  for (const [k, v] of Object.entries({ cat: 'ropes', name: 'Скакалка Тест белая', price: '700', color: 'белый', hidden: 'false' })) fd2.append(k, v);
  const saved = await admin('/api/admin/products/' + copy.id, { method: 'PUT', form: fd2 });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.id, 'skakalka-test-belaya');
  assert.ok(!('draftCopy' in saved.data));
  copy.id = saved.data.id;
  const renamedAgain = new FormData();
  for (const [k, v] of Object.entries({ cat: 'ropes', name: 'Скакалка Тест молочная', price: '700' })) renamedAgain.append(k, v);
  assert.equal((await admin('/api/admin/products/' + copy.id, { method: 'PUT', form: renamedAgain })).data.id, 'skakalka-test-belaya', 'later renames keep the address');

  assert.equal((await admin('/api/admin/products/' + src.id, { method: 'DELETE' })).status, 200);
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await fetch(BASE + copy.img)).status, 200, "deleting the original keeps the copy's photo");
});

test('colour variants: models grouped from names, copies join the model, the group can be cleared', async () => {
  const products = (await client()('/api/data')).data.products;
  const by = id => products.find(p => p.id === id);
  const ropes = products.filter(p => p.id.startsWith('speedjump-'));
  assert.equal(new Set(ropes.map(p => p.group)).size, 1, 'all 9 ropes are one model');
  assert.equal(by('speedjump-red').group, 'skakalka-skorostnaya-two-boots');
  assert.equal(by('two-boots-silver-m').group, by('two-boots-graphite-m').group, 'suitcases M are one model');
  assert.ok(!by('two-boots-black-xl').group, 'the only XL has no other colours');
  assert.ok(!by('dry-glide').group, 'products without a colour are left alone');

  const admin = await adminClient();
  const dup = (await admin('/api/admin/products/grip-lace/duplicate', { method: 'POST' })).data;
  assert.ok(dup.group, 'a copy joins the model of its original');
  const original = (await admin('/api/admin/data')).data.products.find(p => p.id === 'grip-lace');
  assert.equal(original.group, dup.group);

  const fd = new FormData();
  for (const [k, v] of Object.entries({ cat: 'access', name: 'Шнурки чёрные', price: '390', color: 'чёрный', group: '', colorHex: 'nonsense' })) fd.append(k, v);
  const saved = (await admin('/api/admin/products/' + dup.id, { method: 'PUT', form: fd })).data;
  assert.ok(!saved.group, 'an empty field leaves the model');
  assert.ok(!saved.colorHex, 'only #rrggbb colours are kept');
  await admin('/api/admin/products/' + saved.id, { method: 'DELETE' });
});

test('admin: auth, promo code, stock, review moderation', async () => {
  const anon = client();
  assert.equal((await anon('/api/admin/orders')).status, 401);

  const admin = await adminClient();
  const orders = await admin('/api/admin/orders');
  assert.ok(orders.data.orders.length >= 2);

  // promo: 10% off, applied server-side
  assert.equal((await admin('/api/admin/promos', { method: 'POST', body: { code: 'test10', type: 'percent', value: 10 } })).status, 200);
  const shopper = client();
  const check = await shopper('/api/promo/check', { method: 'POST', body: { code: 'TEST10', items: [{ id: 'grip-lace', qty: 1 }] } });
  assert.equal(check.status, 200);
  assert.equal(check.data.discount, 39);
  const quick = await shopper('/api/quick-order', { method: 'POST', body: { productId: 'grip-lace', name: 'П', phone: '+7 999 406-27-06', consent: true, promoCode: 'test10' } });
  assert.equal(quick.data.order.total, 351);

  // out of stock can't be ordered
  assert.equal((await admin('/api/admin/products/warm-leg', { method: 'PATCH', body: { stock: 'out' } })).status, 200);
  assert.equal((await shopper('/api/quick-order', { method: 'POST', body: { productId: 'warm-leg', name: 'П', phone: '+7 999 406-27-06', consent: true } })).status, 400);
  assert.equal((await shopper('/api/restock', { method: 'POST', body: { productId: 'warm-leg', email: 'wait@test.ru', consent: true } })).status, 200);

  // review is hidden until approved
  assert.equal((await shopper('/api/reviews', { method: 'POST', body: { productId: 'dry-glide', name: 'Оля', rating: 5, text: 'Отличные чехлы, рекомендую', consent: true } })).status, 200);
  assert.equal((await shopper('/api/reviews?productId=dry-glide')).data.reviews.length, 0);
  const pending = (await admin('/api/admin/reviews')).data.reviews.find(r => r.status === 'pending');
  assert.equal((await admin(`/api/admin/reviews/${pending.id}`, { method: 'PATCH', body: { status: 'approved' } })).status, 200);
  assert.equal((await shopper('/api/reviews?productId=dry-glide')).data.reviews.length, 1);
  const product = (await shopper('/api/data')).data.products.find(p => p.id === 'dry-glide');
  assert.deepEqual(product.rating, { avg: 5, count: 1 });

  // the «Отзывы» page: every approved review with its product, pre-rendered for search engines
  const all = (await shopper('/api/reviews')).data.reviews;
  assert.equal(all.length, 1);
  assert.equal(all[0].productId, 'dry-glide');
  assert.equal(all[0].productName, product.name);
  assert.ok(!('userId' in all[0]) && !('status' in all[0]));
  const page = await shopper('/reviews');
  assert.equal(page.status, 200);
  assert.match(page.data, /<title>Отзывы покупателей — Two Boots<\/title>/);
  assert.match(page.data, /Отличные чехлы, рекомендую/);
  assert.match((await shopper('/sitemap.xml')).data, /\/reviews</);

  // the shop answers a review: shown under it on the product page and on /reviews, escaped
  assert.equal((await admin(`/api/admin/reviews/${pending.id}`, { method: 'PATCH', body: {} })).status, 400);
  assert.equal((await admin(`/api/admin/reviews/${pending.id}`, { method: 'PATCH', body: { reply: '  Спасибо, Оля! <3  ' } })).status, 200);
  const answered = (await shopper('/api/reviews?productId=dry-glide')).data.reviews[0];
  assert.equal(answered.reply.text, 'Спасибо, Оля! <3');
  assert.ok(answered.reply.at && !('by' in answered.reply), 'who answered stays in the admin');
  assert.equal((await shopper('/api/reviews')).data.reviews[0].reply.text, 'Спасибо, Оля! <3');
  assert.match((await shopper('/reviews')).data, /Ответ Two Boots:<\/b> Спасибо, Оля! &lt;3/);
  assert.equal((await admin('/api/admin/reviews')).data.reviews.find(r => r.id === pending.id).status, 'approved', 'answering keeps the status');
  await admin(`/api/admin/reviews/${pending.id}`, { method: 'PATCH', body: { reply: '' } });
  assert.ok(!('reply' in (await shopper('/api/reviews?productId=dry-glide')).data.reviews[0]));
});

test('articles: drafts hidden, published ones rendered and escaped', async () => {
  const visitor = client();
  assert.equal((await visitor('/api/data')).data.articles.length, 0, 'starter articles arrive as drafts');
  assert.equal((await visitor('/blog')).status, 404);

  const admin = await adminClient();
  const drafts = (await admin('/api/admin/articles')).data.articles;
  assert.equal(drafts.length, 6);

  const form = new FormData();
  form.append('title', 'Тест <script>'); form.append('description', 'desc');
  form.append('body', '## Раздел\n\n- пункт **жирный**\n- [ссылка](/catalog)\n\n<img src=x onerror=alert(1)> [плохо](javascript:alert(1))');
  form.append('published', 'true');
  const created = await admin('/api/admin/articles', { method: 'POST', form });
  assert.equal(created.status, 200, JSON.stringify(created.data));

  const list = (await visitor('/api/data')).data.articles;
  assert.equal(list.length, 1);
  const article = await visitor('/api/articles/' + list[0].slug);
  assert.match(article.data.html, /<h2>Раздел<\/h2>/);
  assert.match(article.data.html, /<b>жирный<\/b>/);
  assert.match(article.data.html, /<a href="\/catalog">ссылка<\/a>/);
  assert.doesNotMatch(article.data.html, /<img|href="javascript/);

  const page = await visitor('/blog/' + list[0].slug);
  assert.equal(page.status, 200);
  assert.match(page.data, /"@type":"BlogPosting"/);
  assert.match(page.data, /<main id="app"><article/, 'article text is in the raw HTML for crawlers');
  assert.doesNotMatch(page.data, /<title>Тест <script>/);
  assert.match((await visitor('/sitemap.xml')).data, /\/blog\//);
});

test('admin can pick "С этим покупают" products; unknown ids are dropped', async () => {
  const admin = await adminClient();
  const form = new FormData();
  form.append('cat', 'bags'); form.append('name', 'Чемодан Алюминиевый Two Boots M (черный)'); form.append('price', '23500');
  form.append('color', 'черный'); form.append('size', 'M'); form.append('specs', '[]');
  form.append('related', JSON.stringify(['grip-lace', 'no-such-product', 'two-boots-black-m', 'grip-lace']));
  const r = await admin('/api/admin/products/two-boots-black-m', { method: 'PUT', form });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.related, ['grip-lace']);
  const product = (await client()('/api/data')).data.products.find(p => p.id === 'two-boots-black-m');
  assert.deepEqual(product.related, ['grip-lace']);
});

test('admin statistics: revenue excludes cancelled orders, days are bucketed', async () => {
  const admin = await adminClient();
  assert.equal((await client()('/api/admin/stats')).status, 401);
  const st = (await admin('/api/admin/stats?days=7')).data;
  assert.equal(st.byDay.length, 7);
  const all = (await admin('/api/admin/orders')).data.orders;
  const live = all.filter(o => o.status !== 'cancelled');
  assert.equal(st.current.orders, live.length);
  assert.equal(st.current.revenue, live.reduce((s, o) => s + o.total, 0));
  assert.equal(st.current.cancelled, all.length - live.length);
  assert.equal(st.byDay.reduce((s, d) => s + d.revenue, 0), st.current.revenue);
  assert.ok(st.topProducts.length > 0);
  assert.equal((await admin('/api/admin/stats?days=365')).data.byDay.length, 365);
});

test('customers never see the manager comment', async () => {
  const buyer = client();
  await buyer('/api/login', { method: 'POST', body: { email: 'buyer@test.ru', password: 'secret1' } });
  const order = (await buyer('/api/orders')).data.orders[0];
  const admin = await adminClient();
  assert.equal((await admin(`/api/admin/orders/${order.id}`, { method: 'PATCH', body: { comment: 'internal note' } })).status, 200);
  const seen = (await buyer('/api/orders')).data.orders[0];
  assert.equal('comment' in seen, false);
});

test('the store is saved atomically: valid JSON, no temp file left behind', () => {
  const file = path.join(dataDir, 'store.json');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(store.orders.length >= 3);
  assert.equal(fs.existsSync(file + '.tmp'), false);
});

test('restore from a backup: round-trips the data, rejects junk, never writes outside DATA_DIR', async () => {
  const AdmZip = require('adm-zip');
  const admin = await adminClient();
  const backup = await admin('/api/admin/backup');
  assert.equal(backup.status, 200);
  const before = (await admin('/api/admin/orders')).data.orders.length;

  const upload = (buf, name = 'b.zip') => { const f = new FormData(); f.append('backup', new Blob([buf]), name); return f; };
  assert.equal((await client()('/api/admin/restore', { method: 'POST', form: upload(backup.data) })).status, 403);
  assert.equal((await admin('/api/admin/restore', { method: 'POST', form: upload(Buffer.from('nope')) })).status, 400);

  const evil = new AdmZip(backup.data);
  evil.addFile('uploads/../../escaped.txt', Buffer.from('x'));
  evil.addFile('../escaped2.txt', Buffer.from('x'));
  const r = await admin('/api/admin/restore', { method: 'POST', form: upload(evil.toBuffer()) });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.orders, before);
  assert.equal(fs.existsSync(path.join(dataDir, '..', 'escaped.txt')) || fs.existsSync(path.join(dataDir, 'escaped.txt')), false);
  assert.equal(fs.existsSync(path.join(dataDir, '..', 'escaped2.txt')), false);
  assert.ok(fs.readdirSync(dataDir).some(f => f.startsWith('store.before-restore-')));
  assert.equal((await admin('/api/admin/orders')).data.orders.length, before);
});

test('colour models are rebuilt once from names with the colour at the end (no brackets)', async () => {
  const AdmZip = require('adm-zip');
  const admin = await adminClient();
  const zip = new AdmZip((await admin('/api/admin/backup')).data);
  const store = JSON.parse(zip.readAsText('store.json'));
  const name = c => `Котик 3D — игрушка Two Boots ${c}`;
  // as on the live site: copies made before copies joined models
  store.products.push(
    { id: 'kot-test', cat: 'access', name: name('Белый'), color: 'Белый', price: 500, specs: [], desc: '', group: 'kotik-3d-igrushka-two-boots-belyy' },
    { id: 'kot-test-red', cat: 'access', name: name('Красный'), color: 'Красный', price: 500, specs: [], desc: '' },
    { id: 'kot-test-bronze', cat: 'access', name: name('Бронзовый'), color: 'Бронзовый', price: 500, specs: [], desc: '' },
  );
  delete store.variantsGrouped2;
  zip.updateFile('store.json', Buffer.from(JSON.stringify(store)));
  const f = new FormData(); f.append('backup', new Blob([zip.toBuffer()]), 'b.zip');
  assert.equal((await admin('/api/admin/restore', { method: 'POST', form: f })).status, 200);

  const products = (await client()('/api/data')).data.products;
  const kots = products.filter(p => p.id.startsWith('kot-test'));
  assert.deepEqual([...new Set(kots.map(p => p.group))], ['kotik-3d-igrushka-two-boots'], 'all three are one model');
  assert.equal(products.find(p => p.id === 'speedjump-red').group, 'skakalka-skorostnaya-two-boots', 'existing models untouched');

  // copying a colour named without brackets joins the same model
  const dup = (await admin('/api/admin/products/kot-test-red/duplicate', { method: 'POST' })).data;
  assert.equal(dup.group, 'kotik-3d-igrushka-two-boots');

  // a form from an admin tab opened before the Model field existed doesn't wipe the model
  const stale = new FormData();
  for (const [k, v] of Object.entries({ cat: 'access', name: name('Красный'), price: '550', color: 'Красный' })) stale.append(k, v);
  assert.equal((await admin('/api/admin/products/kot-test-red', { method: 'PUT', form: stale })).data.group, 'kotik-3d-igrushka-two-boots');

  // a colour added with «Добавить товар» (not a copy) joins its namesakes by itself
  const fresh = new FormData();
  for (const [k, v] of Object.entries({ cat: 'access', name: name('Оранжевый'), price: '500', color: 'Оранжевый' })) fresh.append(k, v);
  const orange = (await admin('/api/admin/products', { method: 'POST', form: fresh })).data;
  const live = (await client()('/api/data')).data.products.find(p => p.id === orange.id);
  assert.equal(live.group, 'kotik-3d-igrushka-two-boots');
  assert.ok(!('groupOff' in live));
});

test('colours of the 30-cell «КотоСоты» are added once from the shipped photos', async () => {
  const AdmZip = require('adm-zip');
  const admin = await adminClient();
  const restoreWith = async edit => {
    const zip = new AdmZip((await admin('/api/admin/backup')).data);
    const store = JSON.parse(zip.readAsText('store.json'));
    edit(store);
    zip.updateFile('store.json', Buffer.from(JSON.stringify(store)));
    const f = new FormData(); f.append('backup', new Blob([zip.toBuffer()]), 'b.zip');
    assert.equal((await admin('/api/admin/restore', { method: 'POST', form: f })).status, 200);
    return (await client()('/api/data')).data.products;
  };
  let products = await restoreWith(st => {
    st.products.push(
      { id: 'koto-30', cat: 'access', name: 'Органайзер для маркеров «КотоСоты» 30 ячеек— бело-фиолетовый', price: 900, sizes: ['30 ячеек'], group: 'kotosoty', specs: [], desc: 'Цвет: бело-фиолетовый. 30 ячеек.', img: '/uploads/koto.jpg', images: ['/uploads/koto2.jpg'], quantity: 4 },
      { id: 'koto-60', cat: 'access', name: 'Органайзер для маркеров «КотоСоты» 60 ячеек— бело-фиолетовый', price: 1500, sizes: ['60 ячеек'], group: 'kotosoty', specs: [], desc: '' },
    );
    delete st.seededColors;
  });
  const koto = products.filter(p => p.group === 'kotosoty');
  const thirty = koto.filter(p => (p.sizes || []).includes('30 ячеек'));
  assert.deepEqual(thirty.map(p => p.color), ['бело-фиолетовый', 'чёрно-белый', 'бело-синий', 'бело-красный', 'бело-чёрный', 'бело-зелёный']);
  const green = thirty.find(p => p.color === 'бело-зелёный');
  assert.equal(green.name, 'Органайзер для маркеров «КотоСоты» 30 ячеек — бело-зелёный');
  assert.equal(green.price, 900);
  assert.equal(green.img, '/images/kotosoty/kotosoty-30-belo-zelenyy.jpg');
  assert.ok(!green.images, 'the purple gallery stays with the purple one');
  assert.equal(green.desc, 'Цвет: бело-зелёный. 30 ячеек.');
  assert.ok(!koto.find(p => p.id === 'koto-60').color, 'the 60-cell one is left as it was');
  assert.equal((await fetch(BASE + green.img)).status, 200);
  assert.equal((await client()('/product/' + green.id)).status, 200);

  // once: a colour the owner deletes doesn't come back on the next start
  assert.equal((await admin('/api/admin/products/' + green.id, { method: 'DELETE' })).status, 200);
  products = await restoreWith(() => {});
  assert.equal(products.filter(p => p.group === 'kotosoty' && p.color).length, 5);
});

test('pre-order: an out-of-stock product the admin marked can still be ordered, marked and without touching stock', async () => {
  const admin = await adminClient();
  const form = fields => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.append(k, v); return f; };
  const made = await admin('/api/admin/products', { method: 'POST', form: form({ cat: 'access', name: 'Тестовый предзаказ', price: '700', quantity: '0', preorder: 'true', preorderNote: 'Отправка через 2 недели' }) });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const ID = made.data.id;
  const pub = async () => (await client()('/api/data')).data.products.find(p => p.id === ID);
  const shown = await pub();
  assert.equal(shown.stock, 'preorder');
  assert.equal(shown.preorderNote, 'Отправка через 2 недели');
  assert.ok(!('preorder' in shown) && !('left' in shown) && !('quantity' in shown));
  assert.match((await client()('/product/' + ID)).data, /schema\.org\/PreOrder/);

  const quick = await client()('/api/quick-order', { method: 'POST', body: { productId: ID, qty: 2, name: 'Пред', phone: '+7 904 431-27-31', consent: true } });
  assert.equal(quick.status, 200, JSON.stringify(quick.data));
  assert.equal(quick.data.order.items[0].name, 'Тестовый предзаказ — предзаказ');
  assert.equal(quick.data.order.items[0].preorder, true);

  const buyer = client();
  assert.equal((await buyer('/api/login', { method: 'POST', body: { email: 'buyer@test.ru', password: 'secret1' } })).status, 200);
  const cartOrder = await buyer('/api/orders', { method: 'POST', body: { items: [{ id: ID, qty: 1 }], delivery: 'pickup' } });
  assert.equal(cartOrder.status, 200, JSON.stringify(cartOrder.data));
  assert.equal(cartOrder.data.order.items[0].preorder, true);

  const raw = async () => (await admin('/api/admin/data')).data.products.find(p => p.id === ID);
  assert.equal((await raw()).quantity, 0, 'pre-orders don\'t take from the shelf');
  assert.equal((await admin('/api/admin/orders/' + quick.data.order.id, { method: 'PATCH', body: { status: 'cancelled' } })).status, 200);
  assert.equal((await raw()).quantity, 0, 'and cancelling one gives nothing back');

  // a form from an admin tab without the pre-order fields keeps them
  await admin('/api/admin/products/' + ID, { method: 'PUT', form: form({ cat: 'access', name: 'Тестовый предзаказ', price: '750', quantity: '0' }) });
  assert.equal((await pub()).stock, 'preorder');

  // in stock again: an ordinary order
  await admin('/api/admin/products/' + ID, { method: 'PATCH', body: { quantity: 3 } });
  assert.ok(!(await pub()).stock);
  const normal = await client()('/api/quick-order', { method: 'POST', body: { productId: ID, qty: 1, name: 'Пред', phone: '+7 904 433-27-33', consent: true } });
  assert.equal(normal.data.order.items[0].name, 'Тестовый предзаказ');
  assert.equal((await raw()).quantity, 2);

  // switched off: sold out means sold out
  await admin('/api/admin/products/' + ID, { method: 'PUT', form: form({ cat: 'access', name: 'Тестовый предзаказ', price: '750', quantity: '0', preorder: 'false' }) });
  assert.equal((await pub()).stock, 'out');
  assert.equal((await client()('/api/quick-order', { method: 'POST', body: { productId: ID, qty: 1, name: 'Пред', phone: '+7 904 434-27-34', consent: true } })).status, 400);
});

test('prices for a group of products: bulk set / % / ₽ with rounding, and one price for every colour', async () => {
  const admin = await adminClient();
  const form = fields => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.append(k, v); return f; };
  const mk = async (color, sizes, price) => (await admin('/api/admin/products', { method: 'POST', form: form({ cat: 'access', name: `Ценник ${sizes} ${color}`, color, sizes, price, group: 'cennik' }) })).data;
  const a = await mk('красный', '30 ячеек', '1000'), b = await mk('синий', '30 ячеек', '1200'), c = await mk('красный', '60 ячеек', '2000');
  const ids = [a.id, b.id, c.id];
  const bulk = price => admin('/api/admin/products/bulk', { method: 'POST', body: { ids, price } });
  const prices = async () => { const all = (await admin('/api/admin/data')).data.products; return ids.map(id => all.find(p => p.id === id).price); };

  assert.equal((await bulk({ mode: 'set', value: 0 })).status, 400);
  assert.equal((await bulk({ mode: 'what', value: 5 })).status, 400);
  assert.equal((await bulk({ mode: 'add', value: -1500 })).status, 400, 'no price below 1 ₽');
  assert.deepEqual(await prices(), [1000, 1200, 2000], 'a refused change changes nothing');

  const up = await bulk({ mode: 'percent', value: 7, round: 10 });
  assert.equal(up.status, 200);
  assert.deepEqual(await prices(), [1070, 1280, 2140]);
  assert.equal(up.data.prices.length, 3);
  await bulk({ mode: 'add', value: -70 });
  assert.deepEqual(await prices(), [1000, 1210, 2070]);
  await bulk({ mode: 'set', value: 1500 });
  assert.deepEqual(await prices(), [1500, 1500, 1500]);

  // one product's price for the other colours of the same size; the 60-cell one keeps its own
  await admin('/api/admin/products/' + c.id, { method: 'PUT', form: form({ cat: 'access', name: c.name, color: 'красный', sizes: '60 ячеек', price: '2700', group: 'cennik' }) });
  await admin('/api/admin/products/' + a.id, { method: 'PUT', form: form({ cat: 'access', name: a.name, color: 'красный', sizes: '30 ячеек', price: '1490', group: 'cennik', priceToModel: 'true' }) });
  assert.deepEqual(await prices(), [1490, 1490, 2700]);
  await admin('/api/admin/products/' + a.id, { method: 'PUT', form: form({ cat: 'access', name: a.name, color: 'красный', sizes: '30 ячеек', price: '1390', group: 'cennik' }) });
  assert.deepEqual(await prices(), [1390, 1490, 2700], 'without the tick only this product changes');
  for (const id of ids) await admin('/api/admin/products/' + id, { method: 'DELETE' });
});

test('the printed certificate batch is issued once on a live store (one with orders)', async () => {
  const AdmZip = require('adm-zip');
  const admin = await adminClient();
  const restoreWith = async edit => {
    const zip = new AdmZip((await admin('/api/admin/backup')).data);
    const store = JSON.parse(zip.readAsText('store.json'));
    edit(store);
    zip.updateFile('store.json', Buffer.from(JSON.stringify(store)));
    const f = new FormData(); f.append('backup', new Blob([zip.toBuffer()]), 'b.zip');
    assert.equal((await admin('/api/admin/restore', { method: 'POST', form: f })).status, 200);
    return (await admin('/api/admin/gift-cards')).data.giftCards.filter(g => g.seed === 'print-2000-x18');
  };
  let cards = await restoreWith(st => { delete st.seededGiftBatches; st.giftCards = st.giftCards.filter(g => !g.seed); });
  assert.equal(cards.length, 18);
  assert.equal(new Set(cards.map(g => g.code)).size, 18);
  assert.ok(cards.every(g => g.initial === 2000 && g.balance === 2000 && g.minOrder === 10000 && g.singleUse && g.active));
  assert.equal(new Set(cards.map(g => g.batch)).size, 1);
  assert.deepEqual(cards.map(g => g.batchNo).sort((a, b) => a - b), Array.from({ length: 18 }, (_, i) => i + 1));
  const sheet = await admin('/admin/gift-cards/print?batch=' + cards[0].batch);
  assert.equal(sheet.data.split('<div class="sheet">').length - 1, 18);
  // never issued twice: not on the next start, not from a backup without the flag
  assert.equal((await restoreWith(() => {})).length, 18);
  assert.equal((await restoreWith(st => { delete st.seededGiftBatches; })).length, 18);
  // a fresh shop with no orders doesn't get them
  const fresh = await restoreWith(st => { delete st.seededGiftBatches; st.giftCards = st.giftCards.filter(g => !g.seed); st.orders = []; });
  assert.equal(fresh.length, 0);
});

test('order sources, sales funnel and sales breakdown in the admin', async () => {
  const ua = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Funnel test' };
  const hit = body => fetch(BASE + '/api/hit', { method: 'POST', headers: { 'Content-Type': 'application/json', ...ua }, body: JSON.stringify(body) });
  await hit({ path: '/?yclid=777&utm_source=yandex', ref: '' });
  await hit({ path: '/product/speedjump-red' });
  await hit({ path: '/product/speedjump-blue' }); // a second product page is still one person at this step
  await hit({ event: 'cart' });
  await hit({ event: 'checkout' });
  await hit({ event: 'checkout' });

  const r = await client()('/api/quick-order', { method: 'POST', body: {
    productId: 'speedjump-red', qty: 1, name: 'Источник', phone: '+7 911 555-44-33', consent: true,
    source: { ref: '', landing: '/catalog?utm_source=yandex&utm_medium=cpc' },
  } });
  assert.equal(r.status, 200);
  assert.equal(r.data.order.source, 'yandex_ads');

  const admin = await adminClient();
  const v = (await admin('/api/admin/visits?days=7')).data;
  const ads = v.sources.find(s => s.source === 'yandex_ads');
  assert.equal(ads.label, 'Яндекс Директ (реклама)');
  assert.equal(ads.visitors, 1);
  assert.equal(ads.orders, 1);
  assert.ok(ads.revenue > 0);
  assert.ok(v.funnel);
  assert.equal(v.funnel.product, 1);
  assert.equal(v.funnel.cart, 1);
  assert.equal(v.funnel.checkout, 1);
  assert.ok(v.funnel.orders >= 1 && v.funnel.visitors >= 1);

  const st = (await admin('/api/admin/stats?days=7')).data;
  assert.ok(st.categories.some(c => c.cat === 'ropes' && c.revenue > 0));
  for (const k of ['paidOnline', 'paidOnlineSum', 'repeatOrders', 'repeatRevenue', 'items']) assert.equal(typeof st.current[k], 'number', k);
  // a second order from the same phone is a repeat purchase
  await client()('/api/quick-order', { method: 'POST', body: { productId: 'speedjump-blue', qty: 1, name: 'Источник', phone: '89115554433', consent: true } });
  const st2 = (await admin('/api/admin/stats?days=7')).data;
  assert.equal(st2.current.repeatOrders, st.current.repeatOrders + 1);
});

test('search engines: verification tags, IndexNow key file, changed pages are sent', async () => {
  const admin = await adminClient();
  const se = (await admin('/api/admin/search-engines')).data;
  assert.match(se.indexNowKey, /^[0-9a-f]{32}$/);
  const key = await client()('/' + se.indexNowKey + '.txt');
  assert.equal(key.status, 200);
  assert.equal(key.data, se.indexNowKey);
  assert.equal((await client()('/0123456789abcdef0123456789abcdef.txt')).status, 404);

  // a whole meta tag pasted from Google works as well as the bare code
  const saved = (await admin('/api/admin/search-engines', { method: 'PUT', body: { google: '<meta name="google-site-verification" content="AbC-123_x" />', bing: '0FED12"><script>' } })).data;
  assert.equal(saved.google, 'AbC-123_x');
  assert.equal(saved.bing, '0FED12script');
  const page = (await client()('/catalog')).data;
  assert.ok(page.includes('<meta name="google-site-verification" content="AbC-123_x">'));
  assert.ok(page.includes('<meta name="msvalidate.01" content="0FED12script">'));
  assert.ok(!page.includes('pmail-verification'));

  // editing one product sends that product (and its category page), not the whole site;
  // changes made by earlier tests are sent first
  await new Promise(r => setTimeout(r, 600));
  const before = fakeYk.indexnow.length;
  assert.equal((await admin('/api/admin/products/speedjump-red', { method: 'PATCH', body: { discountPercent: 7 } })).status, 200);
  for (let i = 0; i < 40 && fakeYk.indexnow.length === before; i++) await new Promise(r => setTimeout(r, 100));
  const sent = fakeYk.indexnow[fakeYk.indexnow.length - 1];
  assert.ok(sent, 'IndexNow request sent');
  assert.equal(sent.key, se.indexNowKey);
  assert.equal(sent.keyLocation, `https://www.two-boots.ru/${se.indexNowKey}.txt`);
  assert.ok(sent.urlList.includes('https://www.two-boots.ru/product/speedjump-red'));
  assert.ok(sent.urlList.length <= 3, sent.urlList.join(' '));

  const all = (await admin('/api/admin/search-engines/indexnow', { method: 'POST' })).data;
  assert.ok(all.last.urls > 10);
  assert.equal(Object.values(all.last.results)[0], 202);
});

test('regions: visitors and orders by region from the IP, delivery cities', async () => {
  const hit = (ip, body) => fetch(BASE + '/api/hit', { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Region test', 'X-Forwarded-For': ip }, body: JSON.stringify(body) });
  await hit('77.88.55.88', { path: '/' });   // Moscow
  await hit('8.8.8.8', { path: '/' });       // USA
  const order = await fetch(BASE + '/api/quick-order', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '77.88.55.88' },
    body: JSON.stringify({ productId: 'speedjump-green', qty: 1, name: 'Регион', phone: '+7 912 000-11-22', consent: true }) });
  assert.equal(order.status, 200);

  const admin = await adminClient();
  const v = (await admin('/api/admin/visits?days=7')).data;
  const moscow = v.regions.find(r => r.region === 'RU:Москва');
  assert.equal(moscow.label, 'Москва');
  assert.ok(moscow.visitors >= 1);
  assert.ok(moscow.orders >= 1 && moscow.revenue > 0);
  assert.match(v.regions.find(r => r.region === 'US').label, /^Соедин[её]нные Штаты/);
  const { data } = await admin('/api/admin/orders');
  const orders = Array.isArray(data) ? data : data.orders;
  assert.ok(orders.some(o => o.region === 'RU:Москва'));

  const st = (await admin('/api/admin/stats?days=7')).data;
  assert.ok(Array.isArray(st.cities));
  st.cities.forEach(c => assert.match(c.city, /^[A-ZА-ЯЁ]/));
});

test('ad spend: channels set against visitors, orders and revenue; morning summary for the bot', async () => {
  const admin = await adminClient();
  const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
  const add = body => admin('/api/admin/ad-spend', { method: 'POST', body });
  assert.equal((await add({ date: today, channel: 'utm:Блог', amount: 100 })).status, 400, 'tag must be latin');
  assert.equal((await add({ date: today, channel: 'yandex_ads', amount: 0 })).status, 400);
  assert.equal((await add({ date: 'вчера', channel: 'yandex_ads', amount: 100 })).status, 400);
  const e1 = (await add({ date: today, channel: 'yandex_ads', amount: 3000, note: 'Директ' })).data.entry;
  await add({ date: today, channel: 'utm:Blog_Anna', amount: 1500 });
  const e3 = (await add({ date: today, channel: 'promo:anna10', amount: 500 })).data.entry;
  assert.equal(e3.channel, 'promo:ANNA10');

  const d = (await admin('/api/admin/ad-spend?days=7')).data;
  const direct = d.channels.find(c => c.channel === 'yandex_ads');
  assert.equal(direct.spend, 3000);
  assert.equal(direct.label, 'Яндекс Директ (реклама)');
  assert.ok(direct.orders >= 1, 'the order from the Direct ad in an earlier test');
  assert.equal(direct.costPerOrder, Math.round(3000 / direct.orders));
  assert.ok(direct.drr > 0);
  assert.equal(d.channels.find(c => c.channel === 'utm:blog_anna').label, 'Метка: blog_anna');
  assert.equal(d.channels.find(c => c.channel === 'promo:ANNA10').visitors, null);
  assert.equal(d.total.spend, 5000);
  assert.equal((await admin('/api/admin/ad-spend/' + e1.id, { method: 'DELETE' })).status, 200);
  assert.equal((await admin('/api/admin/ad-spend?days=7')).data.total.spend, 2000);

  const bot = headers => fetch(BASE + '/api/bot/summary?day=' + today, { headers });
  assert.equal((await bot({})).status, 403);
  assert.equal((await bot({ 'X-Webhook-Token': 'wrong-secret-0123456789ab' })).status, 403);
  const sum = await (await bot({ 'X-Webhook-Token': BOT_SECRET })).json();
  assert.equal(sum.day, today);
  assert.match(sum.text, /Two Boots за \d\d\.\d\d\.\d{4}/);
  assert.match(sum.text, /Заказы: <b>\d+<\/b>/);
  assert.match(sum.text, /Реклама: 2[\s ]000 ₽/);
  assert.ok(!/<(?!\/?b>)/.test(sum.text), 'only <b> tags, everything else escaped');
  const yesterday = await (await fetch(BASE + '/api/bot/summary', { headers: { 'X-Webhook-Token': BOT_SECRET } })).json();
  assert.notEqual(yesterday.day, today);
});

test('new starter articles reach a store that had only the first ones; a deleted one stays deleted', async () => {
  const AdmZip = require('adm-zip');
  const admin = await adminClient();
  const restoreWith = async edit => {
    const zip = new AdmZip((await admin('/api/admin/backup')).data);
    const store = JSON.parse(zip.readAsText('store.json'));
    edit(store);
    zip.updateFile('store.json', Buffer.from(JSON.stringify(store)));
    const f = new FormData(); f.append('backup', new Blob([zip.toBuffer()]), 'b.zip');
    assert.equal((await admin('/api/admin/restore', { method: 'POST', form: f })).status, 200);
    return (await admin('/api/admin/articles')).data.articles.map(a => a.slug);
  };
  const first = ['kak-vybrat-chehly-dlya-lezviy', 'chto-vzyat-na-trenirovku-i-sorevnovaniya', 'uhod-za-lezviyami-konkov'];
  // a store from before: the three first starters, one of them deleted by the owner
  let slugs = await restoreWith(st => {
    st.articles = st.articles.filter(a => first.includes(a.slug) && a.slug !== 'uhod-za-lezviyami-konkov');
    delete st.starterArticles;
  });
  assert.ok(slugs.includes('kak-vybrat-chemodan-dlya-figurista'));
  assert.ok(slugs.includes('chto-podarit-figuristke'));
  assert.ok(!slugs.includes('uhod-za-lezviyami-konkov'), 'deleted before — not brought back');
  const fresh = (await admin('/api/admin/articles')).data.articles.find(a => a.slug === 'chto-podarit-figuristke');
  assert.equal(fresh.published, false, 'arrives as a draft');
  // the owner deletes a new one: it doesn't come back on the next start
  assert.equal((await admin('/api/admin/articles/' + fresh.id, { method: 'DELETE' })).status, 200);
  slugs = await restoreWith(() => {});
  assert.ok(!slugs.includes('chto-podarit-figuristke'));
});

test('phone numbers: real ones in any spelling are kept in one format, placeholders are refused', async () => {
  const quick = phone => client()('/api/quick-order', { method: 'POST', body: { productId: 'speedjump-red', qty: 1, name: 'Телефон', phone, consent: true } });
  for (const fake of ['+79600000000', '+7 960 000-00-00', '+7 912 345-67-89', '+7 999 999-99-99', '12345', '+1 202 555 0100']) {
    const r = await quick(fake);
    assert.equal(r.status, 400, fake);
    assert.match(r.data.error, /номер телефона/);
  }
  const ok = await quick('8 (926) 349-75-86');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.order.phone, '+7 (926) 349-75-86');

  const reg = await client()('/api/register', { method: 'POST', body: { email: 'fake-phone@example.ru', password: 'secret123', name: 'Заглушка', phone: '+7 960 000-00-00', consent: true } });
  assert.equal(reg.status, 400);
  const user = client();
  assert.equal((await user('/api/register', { method: 'POST', body: { email: 'real-phone@example.ru', password: 'secret123', name: 'Настоящий', phone: '9263497586', consent: true } })).status, 200);
  assert.equal((await user('/api/me')).data.user.phone, '+7 (926) 349-75-86');
  assert.equal((await user('/api/me', { method: 'PUT', body: { phone: '+7 900 000-00-00' } })).status, 400);
});
