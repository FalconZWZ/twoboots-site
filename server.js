const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const multer = require('multer');
const nodemailer = require('nodemailer');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
// Optional: if the native image library fails to load, uploads are simply kept as they are.
let sharp = null;
try { sharp = require('sharp'); } catch (err) {
  console.warn('⚠ sharp не загрузился — загружаемые фото не будут сжиматься:', err.message);
}

const app = express();
const port = process.env.PORT || 3000;
// Railway puts one proxy hop in front of the app; without this every visitor
// would share the proxy's IP and the rate limits below would block everyone at once.
app.set('trust proxy', 1);

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data-runtime');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const SEED_FILE = path.join(__dirname, 'data', 'seed.json');

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const DEFAULT_ADMIN_PASSWORD = 'changeme123';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || DEFAULT_ADMIN_PASSWORD;
function adminPasswordProblem(password) {
  if (!password || String(password).length < 8) return 'Пароль администратора — не короче 8 символов';
  if (password === DEFAULT_ADMIN_PASSWORD) return 'Этот пароль стоит по умолчанию — придумайте другой';
  return null;
}
const SESSION_SECRET = process.env.SESSION_SECRET || 'two-boots-dev-secret-change-me';

const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const MAIL_FROM = process.env.MAIL_FROM || 'Two Boots <no-reply@two-boots.ru>';

const mailTransport = SMTP_HOST
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
    })
  : null;

/* ===== Delivery methods =====
   The owner sets them up in the admin (store.deliveryMethods): name, what the customer has to
   fill in (kind), whose parcel it is (carrier — for the tracking link), and how it's paid:
     fixed      — a set price, added to the order total
     onDelivery — by the carrier's tariff, paid on receipt (an optional estimate is shown)
     agree      — the manager quotes it when confirming the order
     free       — free
   plus «free from N ₽» for any of them. Without carrier contracts there are no live quotes;
   the customer finds a pickup point on the map by link and types its address. */
// kind → what the customer fills in: point — city + pickup point address, address — city + address,
// courier — address in Moscow, manager — city only (the manager arranges the rest), pickup — nothing
const DELIVERY_KINDS = {
  point: 'Пункт выдачи',
  address: 'До адреса',
  courier: 'Курьер по Москве',
  manager: 'Через менеджера',
  pickup: 'Самовывоз',
};
const DELIVERY_CARRIERS = { cdek: 'СДЭК', post: 'Почта России', yandex: 'Яндекс Доставка', ozon: 'Ozon', wb: 'Wildberries', avito: 'Авито Доставка', courier: 'Курьер', other: 'Другое' };
const DELIVERY_PRICING = ['fixed', 'onDelivery', 'agree', 'free'];
const DEFAULT_DELIVERY_METHODS = [
  { id: 'cdek', name: 'СДЭК — пункт выдачи', kind: 'point', carrier: 'cdek', pricing: 'onDelivery', mapQuery: 'СДЭК пункт выдачи', note: 'По тарифам СДЭК, обычно 2–7 дней.' },
  { id: 'cdek-door', name: 'СДЭК — курьер до двери', kind: 'address', carrier: 'cdek', pricing: 'onDelivery', note: 'По тарифам СДЭК, обычно 2–7 дней.' },
  { id: 'post', name: 'Почта России', kind: 'address', carrier: 'post', pricing: 'onDelivery', note: 'В любой населённый пункт, обычно 5–14 дней. Укажите адрес с индексом.' },
  { id: 'yandex', name: 'Яндекс Доставка — пункт выдачи', kind: 'point', carrier: 'yandex', pricing: 'onDelivery', mapQuery: 'Яндекс Маркет пункт выдачи' },
  { id: 'ozon', name: 'Ozon — пункт выдачи', kind: 'point', carrier: 'ozon', pricing: 'onDelivery', mapQuery: 'Ozon пункт выдачи' },
  { id: 'wb', name: 'Wildberries — пункт выдачи', kind: 'point', carrier: 'wb', pricing: 'onDelivery', mapQuery: 'Wildberries пункт выдачи' },
  { id: 'avito', name: 'Авито Доставка', kind: 'manager', carrier: 'avito', pricing: 'onDelivery', note: 'Оформим покупку через наше объявление на Авито — менеджер пришлёт ссылку, пункт выдачи вы выберете там.' },
  { id: 'courier', name: 'Курьер по Москве', kind: 'courier', carrier: 'courier', pricing: 'agree', note: '1–2 дня.' },
  { id: 'pickup', name: 'Самовывоз', kind: 'pickup', carrier: 'other', pricing: 'free', note: 'Москва, по договорённости. Адрес и время сообщит менеджер.' },
];
// Names of the four methods orders were placed with before methods became editable
const LEGACY_DELIVERY_NAMES = { cdek: 'СДЭК', post: 'Почта России', courier: 'Курьер по Москве', pickup: 'Самовывоз' };

function cleanDeliveryMethod(m) {
  const str = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const num = v => Math.max(0, Math.min(1e6, Math.round(Number(v) || 0)));
  const id = str(m.id, 30).toLowerCase();
  if (!/^[a-z0-9-]+$/.test(id)) return null;
  return {
    id,
    name: str(m.name, 80) || id,
    kind: DELIVERY_KINDS[m.kind] ? m.kind : 'address',
    carrier: DELIVERY_CARRIERS[m.carrier] ? m.carrier : 'other',
    pricing: DELIVERY_PRICING.includes(m.pricing) ? m.pricing : 'agree',
    price: num(m.price),
    freeFrom: num(m.freeFrom),
    estimate: str(m.estimate, 60),
    note: str(m.note, 300),
    mapQuery: str(m.mapQuery, 80),
    enabled: m.enabled !== false,
  };
}

// What delivery costs for this order: the amount added to the total and how to describe it.
function deliveryQuote(method, goodsTotal) {
  if (method.pricing === 'free' || (method.freeFrom > 0 && goodsTotal >= method.freeFrom)) return { cost: 0, text: 'бесплатно' };
  if (method.pricing === 'fixed') return { cost: method.price, text: method.price.toLocaleString('ru-RU') + ' ₽' };
  if (method.pricing === 'onDelivery') return { cost: 0, text: 'по тарифу перевозчика, оплата при получении' + (method.estimate ? ` (${method.estimate})` : '') };
  return { cost: 0, text: 'стоимость сообщит менеджер' };
}

function deliveryLabel(order) {
  return order.deliveryName || LEGACY_DELIVERY_NAMES[order.delivery] || order.delivery || '';
}

// Where the customer can follow the parcel; carriers without a public tracking page get none.
function trackingUrl(carrier, number) {
  const n = encodeURIComponent(number);
  if (carrier === 'cdek') return `https://www.cdek.ru/ru/tracking/?order_id=${n}`;
  if (carrier === 'post') return `https://www.pochta.ru/tracking?barcode=${n}`;
  return '';
}

// "Доставка: СДЭК — Казань, ул. … · 350 ₽" plus the customer's comment, one line each ('' if absent).
function orderDeliveryLines(order) {
  let text = '';
  if (order.delivery) {
    const where = [order.city, order.address].filter(Boolean).join(', ');
    text += `Доставка: ${deliveryLabel(order)}${where ? ' — ' + where : ''}${order.deliveryPrice ? ' · ' + order.deliveryPrice : ''}\n`;
  }
  if (order.customerComment) text += `Комментарий: ${order.customerComment}\n`;
  return text;
}

function orderPromoLine(order) {
  return (order.promo ? `Промокод ${order.promo.code}: −${order.promo.discount.toLocaleString('ru-RU')} ₽\n` : '')
    + (order.giftCard ? `Подарочный сертификат ${order.giftCard.code}: −${order.giftCard.amount.toLocaleString('ru-RU')} ₽\n` : '');
}

function sendOrderConfirmationEmail(order, user) {
  if (!mailTransport) return;
  const itemsList = order.items.map(it => `${it.name}${it.size ? ' (' + it.size + ')' : ''} — ${it.qty} шт. × ${it.price.toLocaleString('ru-RU')} ₽`).join('\n');
  const itemsHtml = order.items.map(it => `<tr><td style="padding:4px 8px;">${it.name}${it.size ? ' (' + it.size + ')' : ''}</td><td style="padding:4px 8px;">${it.qty}</td><td style="padding:4px 8px;">${it.price.toLocaleString('ru-RU')} ₽</td></tr>`).join('');
  mailTransport.sendMail({
    from: MAIL_FROM,
    to: user.email,
    subject: `Заказ №${order.number} принят — Two Boots`,
    text: `Спасибо за заказ №${order.number}!\n\nВ ближайшее время с вами свяжется менеджер.\n\n${orderDeliveryLines(order)}\nСостав заказа:\n${itemsList}\n\n${orderPromoLine(order)}Итого: ${order.total.toLocaleString('ru-RU')} ₽`,
    html: `<p>Спасибо за заказ <b>№${order.number}</b>!</p><p>В ближайшее время с вами свяжется менеджер.</p>
      <table style="border-collapse:collapse;">${itemsHtml}</table>
      ${order.promo ? `<p>Промокод ${order.promo.code}: −${order.promo.discount.toLocaleString('ru-RU')} ₽</p>` : ''}
      ${order.delivery ? `<p>Доставка: ${escHtml(deliveryLabel(order))}${[order.city, order.address].filter(Boolean).length ? ' — ' + escHtml([order.city, order.address].filter(Boolean).join(', ')) : ''}${order.deliveryPrice ? ' · ' + escHtml(order.deliveryPrice) : ''}</p>` : ''}
      <p><b>Итого: ${order.total.toLocaleString('ru-RU')} ₽</b></p>`,
  }).catch(err => console.error('Не удалось отправить письмо с подтверждением заказа:', err.message));
}

const OWNER_EMAIL = process.env.OWNER_EMAIL || 'dmitry-sokol@mail.ru';
const OWNER_PHONE = process.env.OWNER_PHONE || '79263497586';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const WHATSAPP_CALLMEBOT_APIKEY = process.env.WHATSAPP_CALLMEBOT_APIKEY || '';
// Бот заявок twoboots-botorder: рассылает заказ получателям с кнопкой «Взял в работу»
const BOTORDER_URL = process.env.BOTORDER_URL || '';
const BOTORDER_SECRET = process.env.BOTORDER_SECRET || '';

function orderNotifyText(order) {
  const itemsList = order.items.map(it => `${it.name}${it.size ? ' (' + it.size + ')' : ''} — ${it.qty} шт. × ${it.price.toLocaleString('ru-RU')} ₽`).join('\n');
  return `Новый заказ №${order.number}${order.quick ? ' (в 1 клик)' : ''}\nИмя: ${order.name}\nТелефон: ${order.phone}\n${orderDeliveryLines(order)}\n${itemsList}\n\n${orderPromoLine(order)}Итого: ${order.total.toLocaleString('ru-RU')} ₽${order.source ? `\nИсточник: ${trafficSourceLabel(order.source)}` : ''}`;
}

// The order as the order-desk bot shows it: field name → text
function botOrderFields(order) {
  return {
    // the bot uses it as the request's number, so an order it gets both ways is sent out once
    order_number: String(order.number),
    'Заказ': `№${order.number}${order.quick ? ' (в 1 клик)' : ''}`,
    name: order.name,
    phone: order.phone,
    'Состав': order.items.map(it => `${it.name}${it.size ? ' (' + it.size + ')' : ''} — ${it.qty} шт. × ${it.price.toLocaleString('ru-RU')} ₽`).join('\n'),
    'Итого': `${order.total.toLocaleString('ru-RU')} ₽`,
    ...(order.promo ? { 'Промокод': `${order.promo.code} (−${order.promo.discount.toLocaleString('ru-RU')} ₽)` } : {}),
    ...(order.delivery ? { 'Доставка': `${deliveryLabel(order)}${[order.city, order.address].filter(Boolean).length ? ' — ' + [order.city, order.address].filter(Boolean).join(', ') : ''}${order.deliveryPrice ? ' · ' + order.deliveryPrice : ''}` } : {}),
    ...(order.giftCard ? { 'Сертификат': `${order.giftCard.code} (−${order.giftCard.amount.toLocaleString('ru-RU')} ₽)` } : {}),
    ...(order.customerComment ? { 'Комментарий': order.customerComment } : {}),
    ...(order.source ? { 'Источник': trafficSourceLabel(order.source) } : {}),
  };
}

// Notifies the store owner (not the customer) that a new order/lead came in —
// over every channel that has credentials configured; channels without
// credentials are silently skipped (the startup warning already covers that).
function notifyOwnerNewOrder(order) {
  const text = orderNotifyText(order);

  if (mailTransport) {
    mailTransport.sendMail({
      from: MAIL_FROM,
      to: OWNER_EMAIL,
      subject: `Новый заказ №${order.number} — Two Boots`,
      text,
    }).catch(err => console.error('Не удалось отправить письмо-уведомление владельцу:', err.message));
  }

  if (BOTORDER_URL && BOTORDER_SECRET) {
    fetch(BOTORDER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Token': BOTORDER_SECRET },
      body: JSON.stringify(botOrderFields(order)),
    }).then(r => { if (!r.ok) return r.text().then(t => { throw new Error(t); }); })
      .catch(err => {
        console.error('Не удалось отправить заказ в бот заявок:', err.message);
        sendOwnerTelegram(text); // бот недоступен — хотя бы простое уведомление в Telegram
      });
  } else {
    sendOwnerTelegram(text);
  }

  if (WHATSAPP_CALLMEBOT_APIKEY) {
    const url = `https://api.callmebot.com/whatsapp.php?phone=${OWNER_PHONE}&text=${encodeURIComponent(text)}&apikey=${WHATSAPP_CALLMEBOT_APIKEY}`;
    fetch(url).catch(err => console.error('Не удалось отправить уведомление в WhatsApp:', err.message));
  }
}

function sendOwnerTelegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
  }).then(r => { if (!r.ok) return r.text().then(t => { throw new Error(t); }); })
    .catch(err => console.error('Не удалось отправить уведомление в Telegram:', err.message));
}

// Contact-form messages go to email (reply-to = visitor, so the owner can answer
// straight from the mail client) and to the plain Telegram bot. Not to the
// order-desk bot: its payload is order-shaped, with a "take into work" button.
function notifyOwnerContact({ name, email, message }) {
  const text = `Сообщение с сайта\nИмя: ${name}\nEmail: ${email}\n\n${message}`;
  if (mailTransport) {
    mailTransport.sendMail({
      from: MAIL_FROM,
      to: OWNER_EMAIL,
      replyTo: email,
      subject: `Сообщение с сайта от ${name} — Two Boots`,
      text,
    }).catch(err => console.error('Не удалось отправить сообщение с формы обратной связи:', err.message));
  }
  sendOwnerTelegram(text);
}

function notifyOwnerCancelled(order) {
  const text = `Клиент отменил заказ №${order.number}\nИмя: ${order.name}\nТелефон: ${order.phone}\nИтого: ${order.total.toLocaleString('ru-RU')} ₽`;
  if (mailTransport) {
    mailTransport.sendMail({
      from: MAIL_FROM,
      to: OWNER_EMAIL,
      subject: `Заказ №${order.number} отменён клиентом — Two Boots`,
      text,
    }).catch(err => console.error('Не удалось отправить уведомление об отмене заказа:', err.message));
  }
  sendOwnerTelegram(text);
}

const STATUS_EMAIL_TEXT = {
  processing: 'принят в работу. Менеджер свяжется с вами, чтобы уточнить детали доставки.',
  shipped: 'отправлен.',
  completed: 'выполнен. Спасибо, что выбрали Two Boots!',
  cancelled: 'отменён. Если это ошибка или остались вопросы — просто ответьте на это письмо или позвоните: +7 926 349-75-86.',
};

function sendOrderStatusEmail(order, email) {
  if (!mailTransport || !email || !STATUS_EMAIL_TEXT[order.status]) return;
  const track = order.trackNumber && order.status === 'shipped'
    ? `\n\nТрек-номер: ${order.trackNumber}${order.trackUrl ? '\nОтследить посылку: ' + order.trackUrl : ''}` : '';
  mailTransport.sendMail({
    from: MAIL_FROM,
    to: email,
    replyTo: OWNER_EMAIL,
    subject: `Заказ №${order.number}: статус изменён — Two Boots`,
    text: `Здравствуйте${order.name ? ', ' + order.name : ''}!\n\nВаш заказ №${order.number} ${STATUS_EMAIL_TEXT[order.status]}${track}\n\nИстория заказов — в личном кабинете: https://www.two-boots.ru/account`,
  }).catch(err => console.error('Не удалось отправить письмо о смене статуса заказа:', err.message));
}

function sendPasswordResetEmail(user, link) {
  return mailTransport.sendMail({
    from: MAIL_FROM,
    to: user.email,
    subject: 'Восстановление пароля — Two Boots',
    text: `Здравствуйте!\n\nЧтобы задать новый пароль для личного кабинета Two Boots, перейдите по ссылке (действует 1 час):\n${link}\n\nЕсли вы не запрашивали восстановление пароля, просто проигнорируйте это письмо.`,
    html: `<p>Здравствуйте!</p><p>Чтобы задать новый пароль для личного кабинета Two Boots, перейдите по ссылке (действует 1 час):</p>
      <p><a href="${link}">Задать новый пароль</a></p>
      <p style="color:#777;">Если вы не запрашивали восстановление пароля, просто проигнорируйте это письмо.</p>`,
  });
}

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(BACKUPS_DIR, { recursive: true });
if (!fs.existsSync(DATA_FILE)) {
  fs.copyFileSync(SEED_FILE, DATA_FILE);
}

function readStore() {
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}
// Atomic save: write a temp file, flush it to disk, then rename over store.json. A crash or a
// redeploy mid-write leaves either the old or the new file — never a truncated one.
function writeStore(store) {
  const tmp = DATA_FILE + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(store, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, DATA_FILE);
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(password, salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(check, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Usernames that are always treated as the top-level "super admin" role,
// regardless of case. Only super admins can add/remove other admins.
const SUPER_ADMIN_USERNAMES = ['falconzzz', 'admin'];
function roleFor(username) {
  return SUPER_ADMIN_USERNAMES.includes(String(username).toLowerCase()) ? 'super' : 'admin';
}

// Brings a store up to the current shape: seeds the admin list from env vars if there is none
// (fresh install, or a store.json from before multi-admin support), backfills admin roles and
// adds collections introduced later. Used at startup and after restoring a backup.
// The starter articles shipped before new ones could be added to existing stores
const FIRST_STARTER_ARTICLES = ['kak-vybrat-chehly-dlya-lezviy', 'chto-vzyat-na-trenirovku-i-sorevnovaniya', 'uhod-za-lezviyami-konkov'];
// Colours of an existing product, added once from photos shipped in images/: a copy of the
// product per colour (price, description, stock, model) with its own photo. The source gets its
// own colour so the product page can switch between them. Runs only while the source exists and
// only once (remembered in seededColors), so a colour the owner deletes doesn't come back.
const PRODUCT_COLOR_SEEDS = [{
  key: 'kotosoty-30',
  match: p => /котосот/i.test(p.name || '') && /(^|\D)30\s*яче/i.test(`${p.name} ${p.size || ''} ${(p.sizes || []).join(' ')}`),
  color: 'бело-фиолетовый',
  colors: [
    ['чёрно-белый', '/images/kotosoty/kotosoty-30-cherno-belyy.jpg'],
    ['бело-синий', '/images/kotosoty/kotosoty-30-belo-siniy.jpg'],
    ['бело-красный', '/images/kotosoty/kotosoty-30-belo-krasnyy.jpg'],
    ['бело-чёрный', '/images/kotosoty/kotosoty-30-belo-chernyy.jpg'],
    ['бело-зелёный', '/images/kotosoty/kotosoty-30-belo-zelenyy.jpg'],
  ],
}];
// Order numbers start at ORDER_NUMBER_START (1000, 1001, …). Orders numbered before keep their
// numbers; the next one continues from the larger of the counter and the start.
const ORDER_NUMBER_START = 1000;
function nextOrderNumber(store) {
  return Math.max(Number(store.orderSeq) || 0, ORDER_NUMBER_START - 1) + 1;
}
// Batches of printed certificates the owner asked for, issued once on the live store. The codes
// are made on the server (this repository is public, so they are never written here); the admin
// shows them under Промокоды → Подарочные сертификаты with «печать пачки». A batch is issued
// only once: remembered in seededGiftBatches and on its cards, so restoring an older backup
// doesn't issue it again.
const GIFT_VALID_DAYS = 365;
const GIFT_BATCH_SEEDS = [
  { key: 'print-2000-x18', count: 18, amount: 2000, minOrder: 10000, singleUse: true, note: 'Печатные сертификаты 2 000 ₽ (от 10 000 ₽)', liveOnly: true },
];
// Delivery prices the owner asked for, set once on the live store (the admin can change them
// afterwards under Доставка; remembered in seededDelivery so the owner's later edit stays).
const DELIVERY_PRICE_SEEDS = [
  { key: 'courier-moscow-800', id: 'courier', price: 800 },
];
function seedDeliveryPrices(store) {
  if (!Array.isArray(store.deliveryMethods)) return false;
  const done = new Set(store.seededDelivery || []);
  let changed = false;
  for (const seed of DELIVERY_PRICE_SEEDS) {
    if (done.has(seed.key)) continue;
    const m = store.deliveryMethods.find(x => x.id === seed.id);
    if (m) {
      m.pricing = 'fixed';
      m.price = seed.price;
      m.enabled = true;
    }
    done.add(seed.key);
    store.seededDelivery = [...done];
    changed = true;
  }
  return changed;
}
function seedGiftBatches(store) {
  if (!Array.isArray(store.giftCards)) return false;
  let changed = false;
  const done = new Set(store.seededGiftBatches || []);
  for (const seed of GIFT_BATCH_SEEDS) {
    if (done.has(seed.key)) continue;
    // a fresh install (tests, a new server) has no orders yet: these are for the live shop only
    if (seed.liveOnly && !(store.orders || []).length) continue;
    if (!store.giftCards.some(g => g.seed === seed.key)) {
      const batch = crypto.randomBytes(4).toString('hex');
      for (let i = 1; i <= seed.count; i++) {
        createGiftCard(store, seed.amount, { note: seed.note, batch, batchNo: i, seed: seed.key,
          ...(seed.minOrder ? { minOrder: seed.minOrder } : {}), ...(seed.singleUse ? { singleUse: true } : {}) });
      }
      console.log(`Выпущена пачка сертификатов «${seed.note}»: ${seed.count} шт.`);
    }
    done.add(seed.key);
    store.seededGiftBatches = [...done];
    changed = true;
  }
  return changed;
}
function normalizeStore(store) {
  let changed = false;
  // Search engines: site-verification codes from the admin and the IndexNow key (made once)
  if (!store.searchEngines || !store.searchEngines.indexNowKey) {
    store.searchEngines = { google: '', bing: '', mailru: '', ...(store.searchEngines || {}), indexNowKey: crypto.randomBytes(16).toString('hex') };
    changed = true;
  }
  if (!store.admins || store.admins.length === 0) {
    store.admins = [{ username: ADMIN_USER, passwordHash: hashPassword(ADMIN_PASSWORD), role: 'super' }];
    changed = true;
  } else {
    store.admins.forEach(a => {
      if (!a.role) { a.role = roleFor(a.username); changed = true; }
    });
    if (!store.admins.some(a => a.role === 'super')) {
      store.admins[0].role = 'super';
      changed = true;
    }
  }
  if (!store.users) { store.users = []; changed = true; }
  if (!store.orders) { store.orders = []; changed = true; }
  if (!store.promos) { store.promos = []; changed = true; }
  if (!store.reviews) { store.reviews = []; changed = true; }
  if (!store.restockSubs) { store.restockSubs = []; changed = true; }
  if (!Array.isArray(store.giftCards)) { store.giftCards = []; changed = true; }
  if (!Array.isArray(store.deliveryMethods)) { store.deliveryMethods = DEFAULT_DELIVERY_METHODS.map(cleanDeliveryMethod); changed = true; }
  // Starter articles arrive as drafts: the owner reads them and publishes from the admin.
  // New ones added to data/articles.json later arrive the same way; one the owner deleted
  // is remembered in starterArticles and doesn't come back.
  {
    const starter = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'articles.json'), 'utf8'));
    const seen = new Set(store.starterArticles || (store.articles ? FIRST_STARTER_ARTICLES : []));
    const fresh = starter.filter(a => !seen.has(a.slug) && !(store.articles || []).some(x => x.slug === a.slug));
    if (fresh.length || !store.articles || !store.starterArticles) {
      const now = new Date().toISOString();
      store.articles = [...(store.articles || []), ...fresh.map(a => ({ id: crypto.randomUUID(), ...a, cover: null, published: false, createdAt: now, updatedAt: now }))];
      store.starterArticles = [...new Set([...seen, ...starter.map(a => a.slug)])];
      changed = true;
    }
  }
  if (Array.isArray(store.products) && seedProductColors(store)) changed = true;
  if (seedGiftBatches(store)) changed = true;
  if (seedDeliveryPrices(store)) changed = true;
  if (Array.isArray(store.products) && linkColorModels(store)) changed = true;
  // Starter texts and FAQ for the category pages; the owner edits them in the admin.
  if (!store.categoryContent) {
    const starter = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'category-content.json'), 'utf8'));
    store.categoryContent = Object.fromEntries(Object.entries(starter).filter(([cat]) => store.categories && store.categories[cat]));
    changed = true;
  }
  if (!store.orderSeq) {
    store.orderSeq = store.orders.reduce((max, o) => Math.max(max, o.number || 0), 0);
    changed = true;
  }
  return changed;
}
{
  const store = readStore();
  if (normalizeStore(store)) writeStore(store);
}
function seedProductColors(store) {
  let changed = false;
  const done = new Set(store.seededColors || []);
  PRODUCT_COLOR_SEEDS.filter(seed => !done.has(seed.key)).forEach(seed => {
    const idx = store.products.findIndex(seed.match);
    if (idx === -1) return;
    const src = store.products[idx];
    if (!src.color) src.color = seed.color;
    const base = String(src.name).replace(/\s*[—–]\s*[^—–]*$/, '').trim() || modelBaseName(src);
    if (!src.group || src.group === slugify(src.name)) src.group = slugify(base);
    delete src.groupOff;
    const { id, img, images, hidden, draftCopy, lowStockAlerted, colorHex, ...rest } = src;
    const srcColor = new RegExp(src.color.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    const copies = seed.colors.map(([color, photo]) => {
      const name = `${base} — ${color}`;
      let newId = slugify(name);
      while (store.products.some(p => p.id === newId)) newId += '-' + crypto.randomBytes(2).toString('hex');
      const copy = JSON.parse(JSON.stringify(rest).replace(srcColor, color));
      Object.assign(copy, { id: newId, name, color, group: src.group, img: photo });
      if (src.hidden) copy.hidden = true;
      store.products.push(copy); // pushed one by one so the next id check sees it
      return copy;
    });
    store.products = store.products.filter(p => !copies.includes(p));
    store.products.splice(idx + 1, 0, ...copies); // right after the original in the list
    store.seededColors = [...done.add(seed.key)];
    changed = true;
  });
  return changed;
}

// Colour variants: products named the same apart from their colour — «Скакалка скоростная
// Two Boots (красный)», «Котик 3D … Two Boots Белый» — are one model (group). Runs on start and
// whenever a product is saved: a coloured product without a model (or with one that is just its
// own full name) joins the model of its namesakes. A model the admin cleared on purpose
// (groupOff) is left alone. Returns whether anything changed.
function linkColorModels(store) {
  let changed = false;
  const byBase = {};
  store.products.filter(p => p.color && !p.groupOff).forEach(p => {
    const base = modelBaseName(p).toLowerCase().replace(/ё/g, 'е');
    (byBase[base] = byBase[base] || []).push(p);
  });
  Object.values(byBase).forEach(list => {
    if (list.length < 2) return;
    const loose = p => !p.group || p.group === slugify(p.name);
    const kept = list.find(p => !loose(p));
    const group = kept ? kept.group : slugify(modelBaseName(list[0]));
    list.filter(loose).forEach(p => { if (p.group !== group) { p.group = group; changed = true; } });
  });
  return changed;
}

// The other products of p's model with the same size or variant (the colours of «30 ячеек»,
// not the 60 and 120 of the same model)
const variantLabelOf = p => p.size || (Array.isArray(p.sizes) && p.sizes.length === 1 ? String(p.sizes[0]) : '');
function sameModelVariant(store, p) {
  return store.products.filter(x => x.id !== p.id && p.group && x.group === p.group && variantLabelOf(x) === variantLabelOf(p));
}

// The model's name: the product name without its colour, whether that is in brackets at the
// end («… (красный)») or just the last words («… Two Boots Белый», «… — белый»).
function modelBaseName(p) {
  let base = String(p.name || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  const color = String(p.color || '').trim();
  if (color) {
    const norm = t => t.toLowerCase().replace(/ё/g, 'е');
    if (norm(base).endsWith(norm(color))) base = base.slice(0, base.length - color.length).replace(/[\s,—–-]+$/, '').trim();
  }
  return base || String(p.name || '');
}

function slugify(text) {
  const translit = {
    а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',
    н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'ts',ч:'ch',ш:'sh',щ:'sch',
    ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya'
  };
  return String(text)
    .toLowerCase()
    .split('')
    .map(ch => translit[ch] !== undefined ? translit[ch] : ch)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item';
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOADS_DIR),
    filename: (req, file, cb) => {
      const unique = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      cb(null, unique + path.extname(file.originalname).toLowerCase());
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 }, // phone photos are big; they're shrunk right after upload
  fileFilter: (req, file, cb) => {
    if (/^image\//.test(file.mimetype)) cb(null, true);
    else cb(new Error('Только изображения'));
  },
});

app.use(express.json());
app.use(session({
  store: new FileStore({ path: SESSIONS_DIR, ttl: 7 * 24 * 60 * 60, retries: 0 }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 },
}));

function limiter(limit, windowMinutes, error, extra = {}) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => {
      // X-Forwarded-For is logged too: if every visitor shows the same req.ip, the proxy hop
      // count in `trust proxy` is wrong and the limits are shared by everyone.
      console.warn(`Rate limit: ${req.ip} (xff: ${req.headers['x-forwarded-for'] || '-'}) ${req.method} ${req.originalUrl}`);
      res.status(429).json({ error });
    },
    ...extra,
  });
}
// Only failed attempts count, so a user who logs in successfully never burns the budget.
const loginLimiter = limiter(10, 15, 'Слишком много неудачных попыток входа. Попробуйте через 15 минут.', { skipSuccessfulRequests: true });
// Only successful sign-ups count: a form mistake (no consent tick, taken email) never locks anyone out.
const registerLimiter = limiter(10, 60, 'Слишком много регистраций с вашего адреса. Попробуйте позже.', { skipFailedRequests: true });
// Only placed orders count: a customer fixing a form mistake (no address, no size) is never locked out.
const orderLimiter = limiter(Math.max(1, Number(process.env.ORDERS_PER_IP_15MIN) || 10), 15, 'Слишком много заявок подряд. Попробуйте через несколько минут или позвоните нам.', { skipFailedRequests: true });
// And per customer: at most ORDERS_PER_HOUR placed orders an hour, cart and one-click together.
// Counted by phone number (from the profile for cart orders, from the form for one-click ones),
// not by IP — mobile carriers put thousands of people behind one address.
const ORDERS_PER_HOUR = Math.max(1, Number(process.env.ORDERS_PER_HOUR) || 2);
const customerOrderLimiter = limiter(ORDERS_PER_HOUR, 60,
  `Можно оформить не больше ${ORDERS_PER_HOUR} ${ORDERS_PER_HOUR === 1 ? 'заказа' : 'заказов'} в час. Если нужно срочно — позвоните нам: +7 926 349-75-86.`, {
    skipFailedRequests: true,
    keyGenerator: req => {
      let phone = (req.body || {}).phone;
      if (req.path === '/api/orders') {
        const user = req.session && req.session.userId && readStore().users.find(u => u.id === req.session.userId);
        phone = user && user.phone;
      }
      const digits = String(phone || '').replace(/\D/g, '').slice(-10);
      return digits.length >= 5 ? 'phone:' + digits : 'ip:' + ipKeyGenerator(req.ip);
    },
  });
const contactLimiter = limiter(5, 15, 'Слишком много сообщений подряд. Попробуйте через несколько минут.');
// Generous for real shoppers, but stops anyone from guessing codes by brute force.
const promoLimiter = limiter(20, 15, 'Слишком много попыток ввода промокода. Попробуйте позже.');
// Only accepted reviews count, so fixing a form mistake never locks a real customer out.
const reviewLimiter = limiter(10, 60, 'Слишком много отзывов подряд. Попробуйте позже.', { skipFailedRequests: true });
const restockLimiter = limiter(10, 60, 'Слишком много подписок подряд. Попробуйте позже.', { skipFailedRequests: true });
const resetLimiter = limiter(5, 60, 'Слишком много запросов на восстановление пароля. Попробуйте позже.');

// Uploaded files get a unique name each time, so browsers may keep them for a month.
app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '30d', immutable: true }));
// Only the public assets are served — never the repo root itself, which holds server.js,
// package.json, data/ and (when DATA_DIR is unset) data-runtime/store.json.
// Everything else, "/" and /index.html included, reaches the SPA fallback below.
app.use('/images', express.static(path.join(__dirname, 'images'), { maxAge: '1d' }));
// Libraries the admin's printable pages use (PDF of a certificate batch), served from here rather
// than a CDN that may be slow or blocked
app.use('/vendor', express.static(path.join(__dirname, 'vendor'), { maxAge: '30d', immutable: true }));
const PUBLIC_ROOT_FILES = ['favicon.svg', 'robots.txt', 'yandex_1c7e02c88165d0f5.html', 'colors.js'];
PUBLIC_ROOT_FILES.forEach(file => {
  app.get('/' + file, (req, res) => res.sendFile(path.join(__dirname, file)));
});

// An admin who signed in with the factory password may do nothing but change it.
const MUST_CHANGE = { error: 'Сначала смените пароль по умолчанию', mustChangePassword: true };
function requireAdminSession(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  res.status(401).json({ error: 'unauthorized' });
}
function requireAdmin(req, res, next) {
  if (!(req.session && req.session.isAdmin)) return res.status(401).json({ error: 'unauthorized' });
  if (req.session.mustChangePassword) return res.status(403).json(MUST_CHANGE);
  next();
}
/* ===== Search engines =====
   Verification meta tags for Google Search Console, Bing Webmaster and Mail.ru, and IndexNow:
   when products, articles or category texts change in the admin, the changed pages are sent to
   Yandex and to IndexNow (Bing and its partners) so they are re-indexed in hours, not weeks. */
const INDEXNOW_ENDPOINTS = process.env.INDEXNOW_ENDPOINTS !== undefined
  ? process.env.INDEXNOW_ENDPOINTS.split(',').map(s => s.trim()).filter(Boolean)
  : process.env.NODE_ENV === 'test' ? [] : ['https://yandex.com/indexnow', 'https://api.indexnow.org/indexnow'];
const INDEXNOW_DELAY_MS = Number(process.env.INDEXNOW_DELAY_MS) || 30000;
let indexNowSnapshot = null;   // page path → fingerprint of what the page shows
let indexNowTimer = null;
let indexNowLast = null;       // { at, urls, results: { endpoint host: status } } for the admin

// What each public page shows, hashed: a change in the hash means the page changed
function pageFingerprints(store) {
  const h = v => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 16);
  const map = {};
  store.products.filter(p => !p.hidden).forEach(p => {
    map['/product/' + p.id] = h([p.name, p.price, p.discountPercent, p.desc, p.img, p.images, p.stock, p.specs, p.color, p.size, p.sizes]);
  });
  publishedArticles(store.articles).forEach(a => { map['/blog/' + a.slug] = h([a.title, a.description, a.body, a.cover]); });
  map['/reviews'] = h(allPublicReviews(store).map(r => [r.id, r.reply && r.reply.text]));
  Object.keys(store.categories || {}).forEach(cat => {
    map['/catalog?cat=' + cat] = h([store.categories[cat], (store.categoryContent || {})[cat],
      store.products.filter(p => p.cat === cat && !p.hidden).map(p => [p.id, p.name, p.price, p.discountPercent, p.img])]);
  });
  return map;
}
async function submitIndexNow(paths) {
  const key = readStore().searchEngines.indexNowKey;
  const urlList = [...new Set(paths)].slice(0, 10000).map(p => SITE_ORIGIN + p);
  if (!urlList.length || !INDEXNOW_ENDPOINTS.length) return null;
  const body = JSON.stringify({ host: new URL(SITE_ORIGIN).host, key, keyLocation: `${SITE_ORIGIN}/${key}.txt`, urlList });
  const results = {};
  await Promise.all(INDEXNOW_ENDPOINTS.map(async url => {
    const name = new URL(url).host;
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body, signal: AbortSignal.timeout(15000) });
      results[name] = r.status;
    } catch (e) { results[name] = 'нет связи'; console.error('IndexNow', name, e.message); }
  }));
  indexNowLast = { at: new Date().toISOString(), urls: urlList.length, results };
  return indexNowLast;
}
// Called after admin changes; waits for a quiet moment, then sends only the pages that changed
function scheduleIndexNow() {
  clearTimeout(indexNowTimer);
  indexNowTimer = setTimeout(() => {
    const now = pageFingerprints(readStore());
    const before = indexNowSnapshot || {};
    const changed = [...Object.keys(now).filter(p => now[p] !== before[p]), ...Object.keys(before).filter(p => !(p in now))];
    indexNowSnapshot = now;
    if (changed.length) submitIndexNow(changed).catch(e => console.error('IndexNow:', e.message));
  }, INDEXNOW_DELAY_MS);
  indexNowTimer.unref();
}
app.use('/api/admin', (req, res, next) => {
  if (req.method !== 'GET' && /^\/(products|articles|category-content|restore)/.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 400) scheduleIndexNow(); });
  }
  next();
});
// A verification code may be pasted alone or as the whole <meta> tag from the search engine
function verificationCode(raw) {
  const v = String(raw || '').trim();
  const m = /content=["']([^"']+)["']/i.exec(v);
  return (m ? m[1] : v).replace(/[^A-Za-z0-9_\-=.]/g, '').slice(0, 120);
}

function requireSuperAdmin(req, res, next) {
  if (req.session && req.session.isAdmin && req.session.mustChangePassword) return res.status(403).json(MUST_CHANGE);
  if (req.session && req.session.isAdmin && req.session.role === 'super') return next();
  res.status(403).json({ error: 'Только главный администратор может это делать' });
}
function requireUser(req, res, next) {
  if (req.session && req.session.userId) return next();
  res.status(401).json({ error: 'Войдите в личный кабинет' });
}
// Signs the customer in and answers only once the session is on disk, so the very next request
// (loading orders, a page reload) already sees them as logged in — no second password prompt.
function signIn(req, res, user) {
  req.session.userId = user.id;
  req.session.save(err => {
    if (err) {
      console.error('Не удалось сохранить сессию:', err.message);
      return res.status(500).json({ error: 'Не получилось войти — попробуйте ещё раз' });
    }
    res.json({ user: safeUser(user) });
  });
}

function safeUser(u) {
  return {
    id: u.id, email: u.email, name: u.name, phone: u.phone, city: u.city, address: u.address, consentAt: u.consentAt || null,
    marketing: !!u.marketingConsentAt && !u.noEmails,
    favorites: u.favorites || [],
    cart: (u.cart && u.cart.items) || [],
  };
}

// Cart lines as the storefront sends them: product id, quantity, chosen size
function cleanCartItems(items) {
  return (Array.isArray(items) ? items : []).slice(0, 50).map(l => ({
    id: String((l && l.id) || '').slice(0, 80),
    qty: Math.max(1, Math.min(99, parseInt(l && l.qty, 10) || 1)),
    size: l && l.size ? String(l.size).slice(0, 40) : null,
  })).filter(l => l.id);
}

/* ===== Optional emails: unsubscribe link =====
   Reminders (abandoned cart, review requests) carry a link that turns all of them off.
   The link is signed with SESSION_SECRET, so nobody can unsubscribe someone else. */
function unsubscribeToken(userId) {
  return crypto.createHmac('sha256', SESSION_SECRET).update('unsubscribe:' + userId).digest('hex').slice(0, 32);
}
function unsubscribeUrl(user) {
  return `${SITE_ORIGIN}/unsubscribe?u=${encodeURIComponent(user.id)}&t=${unsubscribeToken(user.id)}`;
}
app.get('/unsubscribe', (req, res) => {
  const id = String(req.query.u || ''), token = String(req.query.t || '');
  const expected = unsubscribeToken(id);
  const store = readStore();
  const user = token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected)) && store.users.find(u => u.id === id);
  if (user) { user.noEmails = true; delete user.marketingConsentAt; writeStore(store); }
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Отписка — Two Boots</title><body style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:520px;margin:80px auto;padding:0 20px;color:#0F161D;">
<h1 style="font-size:1.4rem;">${user ? 'Вы отписались' : 'Ссылка недействительна'}</h1>
<p>${user ? 'Больше не будем присылать напоминания о корзине и просьбы оставить отзыв. Письма о ваших заказах (подтверждение, статус, трек-номер) будут приходить как обычно.' : 'Возможно, ссылка скопировалась не полностью. Отписаться можно и в личном кабинете, во вкладке «Профиль».'}</p>
<p><a href="/" style="color:#FF4B2B;">Вернуться в магазин</a></p></body>`);
});

/* ===== Category texts and FAQ ===== */
// Shown under the products of a category page and pre-rendered for search engines, with
// FAQPage markup so Yandex can show the answers right in the results.
function publicCategoryContent(categories, content) {
  return Object.fromEntries(Object.entries(content || {})
    .filter(([cat, c]) => categories[cat] && ((c.text || '').trim() || (c.faq || []).length))
    .map(([cat, c]) => [cat, { html: renderArticleBody(c.text || ''), faq: c.faq || [] }]));
}
function categoryPageExtras(store, cat) {
  const c = (store.categoryContent || {})[cat];
  if (!c) return {};
  const plain = String(c.text || '').replace(/\*\*|##+\s?|\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
  const faq = (c.faq || []).filter(f => f.q && f.a);
  return {
    description: plain ? plain.slice(0, 157).replace(/\s+\S*$/, '') + '…' : undefined,
    bodyHtml: `<section class="block"><div class="wrap doc-page"><h1>${escHtml(store.categories[cat])}</h1>${renderArticleBody(c.text || '')}`
      + (faq.length ? `<h2>Вопросы и ответы</h2>${faq.map(f => `<h3>${escHtml(f.q)}</h3><p>${escHtml(f.a)}</p>`).join('')}` : '') + '</div></section>',
    faqLd: faq.length ? { '@context': 'https://schema.org', '@type': 'FAQPage',
      mainEntity: faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })) } : null,
  };
}

app.get('/api/admin/category-content', requireAdmin, (req, res) => {
  const store = readStore();
  res.json({ content: store.categoryContent || {}, categories: store.categories });
});

app.put('/api/admin/category-content/:cat', requireAdmin, (req, res) => {
  const store = readStore();
  if (!store.categories[req.params.cat]) return res.status(404).json({ error: 'Категория не найдена' });
  const body = req.body || {};
  const faq = (Array.isArray(body.faq) ? body.faq : []).slice(0, 15)
    .map(f => ({ q: String((f && f.q) || '').trim().slice(0, 200), a: String((f && f.a) || '').trim().slice(0, 1500) }))
    .filter(f => f.q && f.a);
  store.categoryContent = store.categoryContent || {};
  store.categoryContent[req.params.cat] = { text: String(body.text || '').slice(0, 10000), faq };
  writeStore(store);
  res.json({ content: store.categoryContent[req.params.cat], html: renderArticleBody(store.categoryContent[req.params.cat].text) });
});

/* ===== Public data API ===== */
// The shop window never shows exact stock — only «осталось N» when 5 or fewer are left.
const publicProduct = ratings => p => {
  const { quantity, lowStockAlerted, draftCopy, groupOff, preorder, preorderNote, ...rest } = p;
  return {
    ...rest,
    ...(ratings[p.id] ? { rating: ratings[p.id] } : {}),
    ...(isPreorder(p) ? { stock: 'preorder', preorderNote: preorderNote || PREORDER_NOTE_DEFAULT }
      : quantity !== undefined && quantity <= 5 && p.stock !== 'order' ? { left: quantity } : {}),
  };
};
// The public catalog: served at /api/data and also built into every page, so a page shows
// the shop even when a flaky connection loses the second request
function publicData(store) {
  const { categories, products, reviews, articles, deliveryMethods, categoryContent } = store;
  const ratings = productRatings(reviews);
  return {
    categories,
    categoryContent: publicCategoryContent(categories, categoryContent),
    payments: { online: paymentsEnabled() },
    deliveryMethods: deliveryMethods.filter(m => m.enabled).map(publicDeliveryMethod),
    articles: publishedArticles(articles).map(articleSummary),
    products: products.filter(p => !p.hidden).map(publicProduct(ratings)),
  };
}
app.get('/api/data', (req, res) => {
  res.json(publicData(readStore()));
});

/* ===== Articles ===== */
// Bodies are written in a tiny Markdown subset and rendered here, so the storefront and
// crawlers get the same escaped HTML: blank line = new block, "## "/"### " headings,
// "- " bullet lists, "1. " numbered lists, **bold**, [text](/link or https://…).
function renderArticleBody(md) {
  const inline = t => escHtml(t)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]*)\)/g, (m, text, url) =>
      `<a href="${url}"${/^https?:/.test(url) ? ' target="_blank" rel="noopener"' : ''}>${text}</a>`);
  return String(md || '').replace(/\r/g, '').split(/\n\s*\n/).map(block => {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) return '';
    if (lines.length === 1 && /^### /.test(lines[0])) return `<h3>${inline(lines[0].slice(4))}</h3>`;
    if (lines.length === 1 && /^## /.test(lines[0])) return `<h2>${inline(lines[0].slice(3))}</h2>`;
    if (lines.every(l => /^- /.test(l))) return `<ul>${lines.map(l => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`;
    if (lines.every(l => /^\d+[.)] /.test(l))) return `<ol>${lines.map(l => `<li>${inline(l.replace(/^\d+[.)] /, ''))}</li>`).join('')}</ol>`;
    return `<p>${lines.map(inline).join('<br>')}</p>`;
  }).join('\n');
}

const publishedArticles = articles => (articles || [])
  .filter(a => a.published)
  .sort((a, b) => new Date(b.publishedAt || b.createdAt) - new Date(a.publishedAt || a.createdAt));
const articleSummary = a => ({ slug: a.slug, title: a.title, description: a.description, cover: a.cover || null, date: a.publishedAt || a.createdAt });

app.get('/api/articles/:slug', (req, res) => {
  const a = publishedArticles(readStore().articles).find(x => x.slug === req.params.slug);
  if (!a) return res.status(404).json({ error: 'Статья не найдена' });
  res.json({ ...articleSummary(a), updatedAt: a.updatedAt, html: renderArticleBody(a.body) });
});

/* ===== Back-in-stock notifications ===== */
// A customer leaves an email on an out-of-stock product; when the product becomes orderable
// again (stock changed in the admin, or it's un-hidden) everyone waiting gets one email and
// their entries are removed.
const isAvailable = p => !!p && !p.hidden && p.stock !== 'out';

app.post('/api/restock', restockLimiter, (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase().slice(0, 200);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Укажите корректный email' });
  if ((req.body || {}).consent !== true) return res.status(400).json({ error: CONSENT_ERROR });
  const store = readStore();
  const product = store.products.find(p => p.id === req.body.productId && !p.hidden);
  if (!product) return res.status(404).json({ error: 'Товар не найден' });
  if (isAvailable(product)) return res.status(400).json({ error: 'Товар уже в наличии — его можно заказать' });
  if (!store.restockSubs.some(s => s.productId === product.id && s.email === email)) {
    store.restockSubs.push({ id: crypto.randomUUID(), productId: product.id, email, createdAt: new Date().toISOString() });
    writeStore(store);
  }
  res.json({ ok: true });
});

// pairs: [[productBefore, productAfter], …]. Removes the waiting-list entries of products that
// just became available and returns them; the caller writes the store, then sends.
function takeRestockSubs(store, pairs) {
  const due = [];
  for (const [before, after] of pairs) {
    if (isAvailable(before) || !isAvailable(after)) continue;
    const subs = store.restockSubs.filter(s => s.productId === after.id);
    if (!subs.length) continue;
    store.restockSubs = store.restockSubs.filter(s => s.productId !== after.id);
    due.push({ product: after, emails: subs.map(s => s.email) });
  }
  return due;
}

function sendRestockEmails(due) {
  if (!mailTransport) return;
  for (const { product, emails } of due) {
    const url = `${SITE_ORIGIN}/product/${encodeURIComponent(product.id)}`;
    for (const to of emails) {
      mailTransport.sendMail({
        from: MAIL_FROM,
        to,
        subject: `«${product.name}» снова в наличии — Two Boots`,
        text: `Здравствуйте!\n\nВы просили сообщить, когда появится «${product.name}». Товар снова можно заказать${product.stock === 'order' ? ' (под заказ)' : ''}:\n${url}\n\nЦена: ${unitPrice(product).toLocaleString('ru-RU')} ₽\n\nЭто однократное письмо — больше мы не напишем по этому товару.`,
        html: `<p>Здравствуйте!</p><p>Вы просили сообщить, когда появится «${escHtml(product.name)}». Товар снова можно заказать${product.stock === 'order' ? ' (под заказ)' : ''}.</p>
          <p><a href="${url}">Перейти к товару</a> — ${unitPrice(product).toLocaleString('ru-RU')} ₽</p>
          <p style="color:#777;">Это однократное письмо — больше мы не напишем по этому товару.</p>`,
      }).catch(err => console.error('Не удалось отправить письмо о поступлении:', err.message));
    }
  }
}

/* ===== Reviews ===== */
// Only approved reviews are public; averages are rounded to one decimal.
function productRatings(reviews) {
  const acc = {};
  for (const r of reviews || []) {
    if (r.status !== 'approved') continue;
    const a = acc[r.productId] || (acc[r.productId] = { sum: 0, count: 0 });
    a.sum += r.rating; a.count++;
  }
  const out = {};
  for (const [id, a] of Object.entries(acc)) out[id] = { avg: Math.round(a.sum / a.count * 10) / 10, count: a.count };
  return out;
}
const publicReview = r => ({ id: r.id, name: r.name, rating: r.rating, text: r.text, createdAt: r.createdAt, verified: !!r.verified,
  ...(r.reply && r.reply.text ? { reply: { text: r.reply.text, at: r.reply.at } } : {}) });

// ?productId=… — one product's reviews; without it — every approved review of a visible
// product, newest first, with the product's name and photo (the «Отзывы» page)
function allPublicReviews(store) {
  const shown = new Map(store.products.filter(p => !p.hidden).map(p => [p.id, p]));
  return (store.reviews || [])
    .filter(r => r.status === 'approved' && shown.has(r.productId))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map(r => { const p = shown.get(r.productId); return { ...publicReview(r), productId: p.id, productName: p.name, productImg: p.img || (p.images || [])[0] || null }; });
}
app.get('/api/reviews', (req, res) => {
  const store = readStore();
  if (req.query.productId === undefined) return res.json({ reviews: allPublicReviews(store).slice(0, 500) });
  const list = store.reviews
    .filter(r => r.productId === req.query.productId && r.status === 'approved')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map(publicReview);
  res.json({ reviews: list });
});

app.post('/api/reviews', reviewLimiter, (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  const text = String(body.text || '').trim().slice(0, 2000);
  const rating = Math.round(Number(body.rating));
  if (!name) return res.status(400).json({ error: 'Укажите имя' });
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Поставьте оценку от 1 до 5 звёзд' });
  if (text.length < 10) return res.status(400).json({ error: 'Напишите хотя бы пару слов о товаре (от 10 символов)' });
  if (body.consent !== true) return res.status(400).json({ error: CONSENT_ERROR });
  const store = readStore();
  const product = store.products.find(p => p.id === body.productId && !p.hidden);
  if (!product) return res.status(404).json({ error: 'Товар не найден' });
  const userId = (req.session && req.session.userId) || null;
  // "Покупатель" badge: the signed-in author has a non-cancelled order with this product.
  const verified = !!userId && store.orders.some(o => o.userId === userId && o.status !== 'cancelled' && o.items.some(i => i.id === product.id));
  const review = {
    id: crypto.randomUUID(), productId: product.id, name, rating, text,
    userId, verified, status: 'pending', createdAt: new Date().toISOString(),
  };
  store.reviews.push(review);
  writeStore(store);
  notifyOwnerReview(review, product);
  res.json({ ok: true });
});

function notifyOwnerReview(review, product) {
  const text = `Новый отзыв на модерации\nТовар: ${product.name}\nОценка: ${'★'.repeat(review.rating)}${'☆'.repeat(5 - review.rating)}\nИмя: ${review.name}${review.verified ? ' (покупатель)' : ''}\n\n${review.text}\n\nОпубликовать или скрыть: ${SITE_ORIGIN}/admin`;
  if (mailTransport) {
    mailTransport.sendMail({ from: MAIL_FROM, to: OWNER_EMAIL, subject: `Новый отзыв: ${product.name} — Two Boots`, text })
      .catch(err => console.error('Не удалось отправить уведомление об отзыве:', err.message));
  }
  sendOwnerTelegram(text);
}

const SITE_ORIGIN = 'https://www.two-boots.ru';

// Availability: no field = in stock, 'order' = made/brought to order, 'out' = can't be ordered.
const STOCK_VALUES = ['order', 'out'];
function normStock(v) { return STOCK_VALUES.includes(v) ? v : undefined; }
// Pre-order: a product the admin marked «Предзаказ» can still be ordered while it is out of
// stock. Such a line is marked «предзаказ» in the order and doesn't touch the shelf count.
const isPreorder = p => !!p && p.stock === 'out' && !!p.preorder;
const canOrder = p => !!p && (p.stock !== 'out' || !!p.preorder);
const PREORDER_SUFFIX = ' — предзаказ';
const PREORDER_NOTE_DEFAULT = 'Отправим, как только товар поступит, — срок подтвердит менеджер';

function unitPrice(product) {
  return product.discountPercent
    ? Math.round(product.price * (1 - product.discountPercent / 100))
    : product.price;
}

/* ===== Stock quantity =====
   A product may have quantity — how many are on the shelf (absent = not counted). A counted
   product is «в наличии» while quantity > 0 and «нет в наличии» at 0, unless it is sold
   «под заказ». Orders take from it, cancelling gives it back; when it drops to LOW_STOCK
   or less, the owner gets one email until it is topped up again. */
const LOW_STOCK = Math.max(0, Number(process.env.LOW_STOCK) || 2);
function normQuantity(v) {
  if (v === undefined || v === null || String(v).trim() === '') return undefined;
  const n = Math.round(Number(String(v).replace(',', '.')));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 1e6) : NaN;
}
function syncStockWithQuantity(p) {
  if (p.quantity === undefined || p.stock === 'order') return;
  if (p.quantity > 0) delete p.stock; else p.stock = 'out';
  if (p.quantity > LOW_STOCK) delete p.lowStockAlerted;
}
// direction -1 takes an order's items from the shelf, +1 puts them back
function moveStock(store, items, direction) {
  const low = [];
  for (const it of items) {
    if (it.preorder) continue; // nothing was taken from the shelf for it
    const p = store.products.find(x => x.id === it.id);
    if (!p || p.quantity === undefined) continue;
    p.quantity = Math.max(0, p.quantity + direction * it.qty);
    syncStockWithQuantity(p);
    if (direction < 0 && p.quantity <= LOW_STOCK && !p.lowStockAlerted) { p.lowStockAlerted = true; low.push(p); }
  }
  return low;
}
function notifyLowStock(products) {
  if (!products.length || !mailTransport) return;
  const text = products.map(p => `${p.name} — осталось ${p.quantity} шт.`).join('\n');
  mailTransport.sendMail({
    from: MAIL_FROM, to: OWNER_EMAIL,
    subject: `Заканчивается: ${products.map(p => p.name).join(', ')} — Two Boots`,
    text: `Товар заканчивается на складе:\n\n${text}\n\nПополнить остаток: ${SITE_ORIGIN}/admin#products`,
  }).catch(err => console.error('Не удалось отправить уведомление об остатке:', err.message));
}
// Order statuses that hold stock: everything except a cancelled order. Orders placed before
// stock was counted have no stockTaken flag and never move it.
function setOrderStatusStock(store, order, newStatus) {
  if (order.stockTaken === undefined) return [];
  if (!order.stockTaken && newStatus !== 'cancelled') { order.stockTaken = true; return moveStock(store, order.items, -1); }
  if (order.stockTaken && newStatus === 'cancelled') { order.stockTaken = false; moveStock(store, order.items, +1); }
  return [];
}

// For uptime monitoring: 200 only if the data store (Railway volume) is readable and sane.
app.get('/health', (req, res) => {
  try {
    const { products } = readStore();
    fs.accessSync(DATA_DIR, fs.constants.W_OK);
    res.set('Cache-Control', 'no-store').json({ ok: true, products: products.length, uptime: Math.round(process.uptime()) });
  } catch (err) {
    console.error('Health check failed:', err.message);
    res.status(500).json({ ok: false });
  }
});

app.get('/sitemap.xml', (req, res) => {
  const { categories, products } = readStore();
  const staticUrls = ['/', '/catalog', '/gift', '/reviews', '/about', '/contact', '/delivery', '/privacy'];
  const articleUrls = publishedArticles(readStore().articles).map(a => `/blog/${a.slug}`);
  if (articleUrls.length) staticUrls.push('/blog', ...articleUrls);
  const catalogUrls = Object.keys(categories).map(cat => `/catalog?cat=${cat}`);
  const productUrls = products.filter(p => !p.hidden).map(p => `/product/${p.id}`);
  const urls = [...staticUrls, ...catalogUrls, ...productUrls];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url><loc>${SITE_ORIGIN}${u}</loc></url>`).join('\n')}
</urlset>`;
  res.type('application/xml').send(xml);
});

function absoluteImageUrl(img) {
  if (!img) return null;
  return /^https?:\/\//.test(img) ? img : `${SITE_ORIGIN}/${img.replace(/^\//, '')}`;
}
function escXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
// YML wants numeric category ids and short alphanumeric offer ids; our ids are slugs,
// so both are derived from a hash of the slug — stable across restarts and reordering.
function ymlCategoryId(slug) {
  return parseInt(crypto.createHash('sha1').update('cat:' + slug).digest('hex').slice(0, 8), 16);
}
function ymlOfferId(id) {
  return crypto.createHash('sha1').update(id).digest('hex').slice(0, 12);
}

// Product feed for Yandex (Вебмастер → «Товары», Яндекс Бизнес). Hidden and out-of-stock
// products are left out; "под заказ" goes in with available="false", as YML defines it.
app.get('/yml.xml', (req, res) => {
  const { categories, products } = readStore();
  const offers = products.filter(p => !p.hidden && p.stock !== 'out' && p.price > 0 && categories[p.cat]);
  const offerXml = p => {
    const image = absoluteImageUrl(p.img || (p.images || [])[0]);
    const params = [
      ...(p.color ? [['Цвет', p.color]] : []),
      ...(p.size ? [['Размер', p.size]] : []),
      ...(p.specs || []).filter(([k, v]) => k && v),
    ];
    return `      <offer id="${ymlOfferId(p.id)}" available="${p.stock === 'order' ? 'false' : 'true'}">
        <name>${escXml(p.name)}</name>
        <vendor>Two Boots</vendor>
        <url>${SITE_ORIGIN}/product/${encodeURIComponent(p.id)}</url>
        <price>${unitPrice(p)}</price>${p.discountPercent ? `
        <oldprice>${p.price}</oldprice>` : ''}
        <currencyId>RUR</currencyId>
        <categoryId>${ymlCategoryId(p.cat)}</categoryId>${image ? `
        <picture>${escXml(image)}</picture>` : ''}${(p.images || []).map(absoluteImageUrl).filter(u => u !== image).slice(0, 9).map(u => `
        <picture>${escXml(u)}</picture>`).join('')}
        <delivery>true</delivery>
        <pickup>true</pickup>
        <description>${escXml(p.desc || '')}</description>
        <sales_notes>Оплата переводом, по СБП или при получении</sales_notes>${params.map(([k, v]) => `
        <param name="${escXml(k)}">${escXml(v)}</param>`).join('')}
      </offer>`;
  };
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<yml_catalog date="${new Date().toISOString().replace(/\.\d+Z$/, '+00:00')}">
  <shop>
    <name>Two Boots</name>
    <company>Two Boots</company>
    <url>${SITE_ORIGIN}/</url>
    <currencies>
      <currency id="RUR" rate="1"/>
    </currencies>
    <categories>
${Object.entries(categories).map(([slug, label]) => `      <category id="${ymlCategoryId(slug)}">${escXml(label)}</category>`).join('\n')}
    </categories>
    <offers>
${offers.map(offerXml).join('\n')}
    </offers>
  </shop>
</yml_catalog>`;
  res.type('application/xml').send(xml);
});

/* ===== Auth ===== */
app.post('/admin/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  const store = readStore();
  const admin = (store.admins || []).find(a => a.username === username);
  if (admin && verifyPassword(password || '', admin.passwordHash)) {
    req.session.isAdmin = true;
    req.session.username = username;
    req.session.role = admin.role;
    req.session.mustChangePassword = password === DEFAULT_ADMIN_PASSWORD;
    return res.json({ ok: true, mustChangePassword: req.session.mustChangePassword });
  }
  res.status(401).json({ error: 'Неверный логин или пароль' });
});
app.post('/admin/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});
app.get('/admin/session', (req, res) => {
  res.json({
    loggedIn: !!(req.session && req.session.isAdmin),
    username: req.session && req.session.username,
    role: req.session && req.session.role,
    mustChangePassword: !!(req.session && req.session.mustChangePassword),
  });
});
app.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-cache').type('html')
    .send(fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8').replace('</head>', () => `<meta name="admin-build" content="${ADMIN_BUILD_ID}">\n</head>`));
});

/* ===== Admin: manage admin accounts ===== */
app.get('/api/admin/admins', requireAdmin, (req, res) => {
  const store = readStore();
  res.json({
    admins: store.admins.map(a => ({ username: a.username, role: a.role })),
    me: req.session.username,
    isSuper: req.session.role === 'super',
  });
});
app.post('/api/admin/admins', requireSuperAdmin, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Логин и пароль обязательны' });
  const weak = adminPasswordProblem(password);
  if (weak) return res.status(400).json({ error: weak });
  const store = readStore();
  if (store.admins.some(a => a.username === username)) return res.status(400).json({ error: 'Такой логин уже существует' });
  store.admins.push({ username, passwordHash: hashPassword(password), role: roleFor(username) });
  writeStore(store);
  res.json({ admins: store.admins.map(a => ({ username: a.username, role: a.role })) });
});
app.put('/api/admin/admins/:username/password', requireAdminSession, (req, res) => {
  const store = readStore();
  const { username } = req.params;
  const { password } = req.body || {};
  if (req.session.username !== username && req.session.role !== 'super') {
    return res.status(403).json({ error: 'Можно менять только свой пароль' });
  }
  if (req.session.mustChangePassword && req.session.username !== username) return res.status(403).json(MUST_CHANGE);
  const weak = adminPasswordProblem(password);
  if (weak) return res.status(400).json({ error: weak });
  const admin = store.admins.find(a => a.username === username);
  if (!admin) return res.status(404).json({ error: 'Администратор не найден' });
  admin.passwordHash = hashPassword(password);
  writeStore(store);
  if (req.session.username === username) req.session.mustChangePassword = false;
  res.json({ ok: true });
});
app.delete('/api/admin/admins/:username', requireSuperAdmin, (req, res) => {
  const store = readStore();
  const { username } = req.params;
  if (store.admins.length <= 1) return res.status(400).json({ error: 'Нельзя удалить последнего администратора' });
  const idx = store.admins.findIndex(a => a.username === username);
  if (idx === -1) return res.status(404).json({ error: 'Администратор не найден' });
  if (store.admins[idx].role === 'super' && store.admins.filter(a => a.role === 'super').length <= 1) {
    return res.status(400).json({ error: 'Нельзя удалить последнего главного администратора' });
  }
  store.admins.splice(idx, 1);
  writeStore(store);
  if (req.session.username === username) {
    req.session.destroy(() => res.json({ ok: true, selfDeleted: true }));
  } else {
    res.json({ ok: true });
  }
});

/* ===== Admin: full data (includes hidden products) ===== */
app.get('/api/admin/data', requireAdmin, (req, res) => {
  const { categories, products, restockSubs } = readStore();
  const restockCounts = {};
  restockSubs.forEach(s => { restockCounts[s.productId] = (restockCounts[s.productId] || 0) + 1; });
  res.json({ categories, products, restockCounts });
});

/* ===== Customer accounts ===== */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A Russian phone number, however it is typed: «8 (926) 349-75-86», «+79263497586» …
// Placeholder numbers people type to get past the form — a long run of one digit
// (+7 960 000-00-00) or a counting sequence (+7 912 345-67-89) — are refused.
const PHONE_ERROR = 'Проверьте номер телефона: нужен настоящий российский номер, 11 цифр с +7 или 8 — по нему мы подтверждаем заказ';
function phoneDigits(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '8') d = '7' + d.slice(1);
  if (d.length === 10 && d[0] === '9') d = '7' + d;
  return d;
}
function phoneProblem(raw) {
  const d = phoneDigits(raw);
  if (!/^7[3489]\d{9}$/.test(d)) return PHONE_ERROR;
  const national = d.slice(1), subscriber = d.slice(4);
  if (/(\d)\1{5}/.test(national)) return PHONE_ERROR;
  if ('01234567890'.includes(subscriber) || '09876543210'.includes(subscriber)) return PHONE_ERROR;
  return null;
}
// Stored the same way everywhere: +7 (926) 349-75-86
function formatPhone(raw) {
  const d = phoneDigits(raw);
  return `+7 (${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9, 11)}`;
}

// 152-ФЗ: every form that collects personal data needs an explicit, unticked-by-default consent.
const CONSENT_ERROR = 'Нужно согласие на обработку персональных данных';

app.post('/api/register', registerLimiter, (req, res) => {
  const { email, password, name, phone, city, address } = req.body || {};
  if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Укажите корректный email' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Пароль должен быть не короче 6 символов' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Укажите ФИО' });
  if (!phone || !phone.trim()) return res.status(400).json({ error: 'Укажите номер телефона' });
  if (phoneProblem(phone)) return res.status(400).json({ error: phoneProblem(phone) });
  if (req.body.consent !== true) return res.status(400).json({ error: CONSENT_ERROR });
  const store = readStore();
  const normalizedEmail = email.trim().toLowerCase();
  if (store.users.some(u => u.email.toLowerCase() === normalizedEmail)) {
    return res.status(400).json({ error: 'Пользователь с таким email уже зарегистрирован' });
  }
  const user = {
    id: crypto.randomUUID(),
    email: email.trim(),
    passwordHash: hashPassword(password),
    name, phone: formatPhone(phone), city: city || '', address: address || '',
    consentAt: new Date().toISOString(),
    // separate, optional consent to reminders and news (38-ФЗ «О рекламе»)
    ...(req.body.marketing === true ? { marketingConsentAt: new Date().toISOString() } : {}),
    createdAt: new Date().toISOString(),
  };
  store.users.push(user);
  writeStore(store);
  signIn(req, res, user);
});

app.post('/api/login', loginLimiter, (req, res) => {
  const { email, password } = req.body || {};
  const store = readStore();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const user = store.users.find(u => u.email.toLowerCase() === normalizedEmail);
  if (!user || !verifyPassword(password || '', user.passwordHash)) {
    return res.status(401).json({ error: 'Неверный email или пароль' });
  }
  signIn(req, res, user);
});

/* ===== Password recovery ===== */
// Only a SHA-256 of the token is stored, so a leaked store.json/backup can't be used to
// reset passwords. The token goes in the link's #fragment: fragments never reach server
// logs or the Referer header, and the page strips it from the address bar right away.
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

app.post('/api/password/forgot', resetLimiter, async (req, res) => {
  if (!mailTransport) {
    return res.status(503).json({ error: 'Восстановление пароля временно недоступно — позвоните нам: +7 926 349-75-86' });
  }
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Укажите корректный email' });
  const store = readStore();
  const user = store.users.find(u => u.email.toLowerCase() === email);
  // Same answer whether or not the account exists — the form must not reveal who is registered.
  if (user) {
    const token = crypto.randomBytes(32).toString('hex');
    user.resetTokenHash = hashToken(token);
    user.resetExpires = Date.now() + RESET_TOKEN_TTL_MS;
    writeStore(store);
    try {
      await sendPasswordResetEmail(user, `${SITE_ORIGIN}/reset-password#${token}`);
    } catch (err) {
      console.error('Не удалось отправить письмо для восстановления пароля:', err.message);
      return res.status(500).json({ error: 'Не удалось отправить письмо. Попробуйте позже.' });
    }
  }
  res.json({ ok: true });
});

app.post('/api/password/reset', resetLimiter, (req, res) => {
  const { token, password } = req.body || {};
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'Пароль должен быть не короче 6 символов' });
  if (!token || typeof token !== 'string') return res.status(400).json({ error: 'Ссылка недействительна' });
  const store = readStore();
  const tokenHash = hashToken(token);
  const user = store.users.find(u => u.resetTokenHash === tokenHash);
  if (!user || !user.resetExpires || user.resetExpires < Date.now()) {
    return res.status(400).json({ error: 'Ссылка устарела или уже использована — запросите восстановление ещё раз' });
  }
  user.passwordHash = hashPassword(String(password));
  delete user.resetTokenHash;
  delete user.resetExpires;
  writeStore(store);
  signIn(req, res, user);
});

app.post('/api/logout', (req, res) => {
  delete req.session.userId;
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  if (!req.session || !req.session.userId) return res.json({ loggedIn: false });
  const store = readStore();
  const user = store.users.find(u => u.id === req.session.userId);
  if (!user) return res.json({ loggedIn: false });
  res.json({ loggedIn: true, user: safeUser(user) });
});

app.put('/api/me', requireUser, (req, res) => {
  const { name, phone, city, address } = req.body || {};
  if (name !== undefined && !name.trim()) return res.status(400).json({ error: 'Укажите ФИО' });
  if (phone !== undefined && !phone.trim()) return res.status(400).json({ error: 'Укажите номер телефона' });
  if (phone !== undefined && phoneProblem(phone)) return res.status(400).json({ error: phoneProblem(phone) });
  const store = readStore();
  const user = store.users.find(u => u.id === req.session.userId);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  if (name !== undefined) user.name = name;
  if (phone !== undefined) user.phone = formatPhone(phone);
  if (city !== undefined) user.city = city;
  if (address !== undefined) user.address = address;
  if (req.body.marketing === true) { user.marketingConsentAt = user.marketingConsentAt || new Date().toISOString(); delete user.noEmails; }
  if (req.body.marketing === false) { delete user.marketingConsentAt; user.noEmails = true; }
  writeStore(store);
  res.json({ user: safeUser(user) });
});

// The cart of a signed-in customer is kept on the server too: it follows them to other
// devices and lets the shop remind them about it (only if they agreed to reminders).
app.put('/api/cart', requireUser, (req, res) => {
  const store = readStore();
  const user = store.users.find(u => u.id === req.session.userId);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  const items = cleanCartItems((req.body || {}).items);
  const same = user.cart && JSON.stringify(user.cart.items) === JSON.stringify(items);
  if (!same) {
    if (items.length) user.cart = { items, updatedAt: new Date().toISOString() };
    else delete user.cart;
    writeStore(store);
  }
  res.json({ ok: true });
});

app.put('/api/favorites', requireUser, (req, res) => {
  const store = readStore();
  const user = store.users.find(u => u.id === req.session.userId);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  const ids = [...new Set((Array.isArray((req.body || {}).ids) ? req.body.ids : []).map(String))]
    .filter(id => store.products.some(p => p.id === id)).slice(0, 200);
  if (ids.length) user.favorites = ids; else delete user.favorites;
  writeStore(store);
  res.json({ favorites: ids });
});

/* ===== Pricing & promo codes ===== */
// The size recorded on an order line: one of the product's size options (false if a product
// with options arrives without a valid one), else the variant's own fixed size, else null.
function orderSize(product, requested) {
  if (product.sizes && product.sizes.length) return product.sizes.includes(requested) ? requested : false;
  return product.size || null;
}

// Server-side prices for a cart: client prices are never trusted.
function priceItems(store, items) {
  const lines = [];
  let subtotal = 0, giftSubtotal = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const gift = giftAmount(item.id);
    if (gift) {
      const qty = Math.max(1, Math.min(10, Number(item.qty) || 1));
      lines.push({ id: `gift-${gift}`, name: `Подарочный сертификат на ${gift.toLocaleString('ru-RU')} ₽`, size: null, price: gift, qty, gift: true });
      subtotal += gift * qty; giftSubtotal += gift * qty;
      continue;
    }
    const product = store.products.find(p => p.id === item.id && !p.hidden);
    if (!product) continue;
    if (!canOrder(product)) return { error: `«${product.name}» сейчас нет в наличии — уберите его из корзины` };
    const size = orderSize(product, item.size);
    if (size === false) return { error: `Выберите размер для «${product.name}»` };
    const qty = Math.max(1, Math.min(99, Number(item.qty) || 1));
    const price = unitPrice(product);
    lines.push(isPreorder(product)
      ? { id: product.id, name: product.name + PREORDER_SUFFIX, size, price, qty, preorder: true }
      : { id: product.id, name: product.name, size, price, qty });
    subtotal += price * qty;
  }
  const short = stockShortage(store, lines);
  if (short) return { error: short };
  return { lines, subtotal, giftSubtotal };
}

/* ===== Gift certificates =====
   Bought like goods (cart items gift-1000 … gift-10000, no delivery needed when the cart holds
   only certificates). The codes are issued once payment is confirmed — by the admin's button
   or by online payment — and emailed to the buyer. A certificate pays for goods and delivery
   (not for other certificates), can be spent in parts, lasts a year, and a cancelled order
   gives back what it took from it. */
const GIFT_AMOUNTS = [1000, 2000, 3000, 5000, 10000];
function giftAmount(id) {
  const m = /^gift-(\d+)$/.exec(String(id || ''));
  const n = m ? Number(m[1]) : 0;
  return GIFT_AMOUNTS.includes(n) ? n : 0;
}
// «TB-ABCD-EFGH», «tb abcd efgh» and «ABCDEFGH» are the same code
const normGiftCode = c => { const n = String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); return n.length === 8 ? 'TB' + n : n; };
function newGiftCode(store) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (;;) {
    const raw = Array.from(crypto.randomBytes(8), b => abc[b % abc.length]).join('');
    const code = `TB-${raw.slice(0, 4)}-${raw.slice(4)}`;
    if (!store.giftCards.some(g => g.code === code)) return code;
  }
}
function createGiftCard(store, amount, extra = {}) {
  const now = new Date();
  const card = {
    code: newGiftCode(store), initial: amount, balance: amount, active: true,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + GIFT_VALID_DAYS * 86400000).toISOString().slice(0, 10),
    history: [], ...extra,
  };
  store.giftCards.push(card);
  return card;
}
// goodsTotal: the order's goods after discounts — checked against the card's minOrder
// (left out when only looking the card up, as /api/gift/check does).
function findGiftCard(store, raw, goodsTotal) {
  const wanted = normGiftCode(raw);
  if (!wanted) return {};
  const card = store.giftCards.find(g => normGiftCode(g.code) === wanted);
  if (!card) return { error: 'Сертификат с таким кодом не найден' };
  if (!card.active) return { error: 'Этот сертификат отключён' };
  if (card.expiresAt < moscowDay(new Date().toISOString())) return { error: 'Срок действия сертификата истёк' };
  if (card.balance <= 0) return { error: card.singleUse && card.history.length ? 'Этот сертификат уже использован' : 'На сертификате не осталось денег' };
  if (card.minOrder && goodsTotal !== undefined && goodsTotal < card.minOrder) {
    return { error: `Сертификат действует при заказе от ${card.minOrder.toLocaleString('ru-RU')} ₽ — добавьте товаров ещё на ${(card.minOrder - goodsTotal).toLocaleString('ru-RU')} ₽` };
  }
  return { card };
}
// What the storefront may know about a card
const publicGiftCard = card => ({ code: card.code, balance: card.balance, expiresAt: card.expiresAt,
  ...(card.minOrder ? { minOrder: card.minOrder } : {}), ...(card.singleUse ? { singleUse: true } : {}) });
// Cancelling an order returns what it took from a certificate; reviving it takes it again.
function setOrderGiftHold(store, order, newStatus) {
  if (!order.giftCard) return;
  const card = store.giftCards.find(g => g.code === order.giftCard.code);
  if (!card) return;
  // a single-use card is spent whole: what the order didn't need is lost (burned), and comes
  // back with the rest if the order is cancelled
  const burned = order.giftCard.burned || 0;
  if (order.giftHeld && newStatus === 'cancelled') {
    card.balance += order.giftCard.amount + burned;
    card.history.push({ orderNumber: order.number, amount: order.giftCard.amount + burned, at: new Date().toISOString(), refund: true });
    order.giftHeld = false;
  } else if (!order.giftHeld && newStatus !== 'cancelled') {
    const amount = Math.min(card.balance, order.giftCard.amount);
    const rest = card.singleUse ? card.balance - amount : 0;
    card.balance -= amount + rest;
    card.history.push({ orderNumber: order.number, amount: -(amount + rest), at: new Date().toISOString() });
    order.total += order.giftCard.amount - amount;
    order.giftCard.amount = amount;
    if (rest) order.giftCard.burned = rest; else delete order.giftCard.burned;
    order.giftHeld = true;
  }
}
// Issue the certificates an order paid for (once) and email the codes to the buyer.
function issueGiftCards(store, order) {
  if (order.giftCodes || !order.items.some(it => it.gift)) return null;
  order.giftCodes = [];
  for (const it of order.items.filter(i => i.gift)) {
    for (let i = 0; i < it.qty; i++) {
      const card = createGiftCard(store, it.price, { orderNumber: order.number });
      order.giftCodes.push({ code: card.code, amount: card.initial, expiresAt: card.expiresAt });
    }
  }
  return order.giftCodes;
}
function sendGiftCodesEmail(order, email) {
  if (!mailTransport || !email || !order.giftCodes) return;
  const list = order.giftCodes.map(g => `${g.code} — ${g.amount.toLocaleString('ru-RU')} ₽ (действует до ${g.expiresAt.split('-').reverse().join('.')})`).join('\n');
  mailTransport.sendMail({
    from: MAIL_FROM, to: email, replyTo: OWNER_EMAIL,
    subject: `Подарочный сертификат Two Boots — заказ №${order.number}`,
    text: `Здравствуйте${order.name ? ', ' + order.name : ''}!\n\nСпасибо за покупку! Ваши подарочные сертификаты:\n\n${list}\n\nКак использовать: при оформлении заказа на ${SITE_ORIGIN} введите код в поле «Подарочный сертификат». Сертификатом можно оплатить товары и доставку, тратить его можно частями.\n\nКоды также есть в личном кабинете: ${SITE_ORIGIN}/account`,
  }).catch(err => console.error('Не удалось отправить сертификаты:', err.message));
}
// '' if the shelf has enough of every counted product for these lines, else what is missing
function stockShortage(store, lines) {
  const wanted = {};
  lines.filter(l => !l.preorder).forEach(l => { wanted[l.id] = (wanted[l.id] || 0) + l.qty; });
  for (const [id, qty] of Object.entries(wanted)) {
    const p = store.products.find(x => x.id === id);
    if (p && p.quantity !== undefined && p.stock !== 'order' && qty > p.quantity) {
      return p.quantity > 0 ? `«${p.name}» осталось только ${p.quantity} шт. — уменьшите количество` : `«${p.name}» закончился — уберите его из корзины`;
    }
  }
  return '';
}

const PROMO_TYPES = ['percent', 'fixed'];
const normPromoCode = c => String(c || '').trim().toUpperCase();

// { promo, discount } for a usable code, { error } for a bad one, {} when no code was given.
// The discount applies on top of per-product discounts (subtotal is already discounted).
function applyPromo(store, rawCode, subtotal) {
  const code = normPromoCode(rawCode);
  if (!code) return {};
  const promo = store.promos.find(p => p.code === code);
  if (!promo || !promo.active) return { error: 'Такого промокода нет' };
  // expiresAt is a date; the code works through the end of that day, Moscow time.
  if (promo.expiresAt && Date.now() > new Date(`${promo.expiresAt}T23:59:59+03:00`).getTime()) {
    return { error: 'Срок действия промокода истёк' };
  }
  if (promo.maxUses && (promo.uses || 0) >= promo.maxUses) return { error: 'Промокод больше не действует' };
  if (promo.minTotal && subtotal < promo.minTotal) {
    return { error: `Промокод действует для заказов от ${promo.minTotal.toLocaleString('ru-RU')} ₽` };
  }
  const discount = promo.type === 'percent'
    ? Math.round(subtotal * promo.value / 100)
    : Math.min(promo.value, subtotal);
  return { promo, discount };
}

function promoSummary(promo) {
  return { code: promo.code, type: promo.type, value: promo.value, minTotal: promo.minTotal || 0 };
}

app.post('/api/promo/check', promoLimiter, (req, res) => {
  const { code, items } = req.body || {};
  const store = readStore();
  const { subtotal: all, giftSubtotal, error: itemsError } = priceItems(store, items);
  if (itemsError) return res.status(400).json({ error: itemsError });
  const subtotal = all - giftSubtotal; // certificates are never discounted
  const { promo, discount, error } = applyPromo(store, code, subtotal);
  if (error) return res.status(400).json({ error });
  if (!promo) return res.status(400).json({ error: 'Введите промокод' });
  res.json({ ...promoSummary(promo), discount, subtotal });
});

/* ===== Orders ===== */
// What a customer may see of their own order: everything except the manager's internal note.
function customerOrder(order) {
  const { comment, source, region, ...rest } = order;
  return rest;
}

app.get('/api/orders', requireUser, (req, res) => {
  const store = readStore();
  const orders = store.orders
    .filter(o => o.userId === req.session.userId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map(customerOrder);
  res.json({ orders });
});

app.post('/api/orders', orderLimiter, customerOrderLimiter, requireUser, async (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Корзина пуста' });
  const store = readStore();
  const user = store.users.find(u => u.id === req.session.userId);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  if (!user.name || !user.name.trim() || !user.phone || !user.phone.trim() || !user.email) {
    return res.status(400).json({ error: 'Заполните имя, телефон и email в профиле, чтобы оформить заказ' });
  }
  if (phoneProblem(user.phone)) {
    return res.status(400).json({ error: 'Укажите в профиле настоящий номер телефона — по нему мы подтверждаем заказ' });
  }
  // Accounts registered before the consent checkbox existed give it with their next order.
  if (!user.consentAt) {
    if (req.body.consent !== true) return res.status(400).json({ error: CONSENT_ERROR });
    user.consentAt = new Date().toISOString();
  }

  const { lines, subtotal, giftSubtotal, error: itemsError } = priceItems(store, items);
  if (itemsError) return res.status(400).json({ error: itemsError });
  if (lines.length === 0) return res.status(400).json({ error: 'Товары не найдены' });
  // only certificates: nothing to deliver, the codes go by email
  const giftOnly = lines.every(l => l.gift);
  const goodsSubtotal = subtotal - giftSubtotal;

  const delivery = giftOnly ? '' : String(req.body.delivery || '');
  const method = giftOnly
    ? { id: '', name: 'Электронный сертификат — на email', kind: 'pickup', carrier: 'other', pricing: 'free' }
    : store.deliveryMethods.find(m => m.id === delivery && m.enabled);
  if (!method) return res.status(400).json({ error: 'Выберите способ доставки' });
  const kind = method.kind;
  const city = kind === 'pickup' ? '' : kind === 'courier' ? 'Москва' : String(req.body.city || '').trim().slice(0, 100);
  const address = kind === 'pickup' || kind === 'manager' ? '' : String(req.body.address || '').trim().slice(0, 300);
  if (kind !== 'pickup' && kind !== 'courier' && !city) return res.status(400).json({ error: 'Укажите город' });
  if (kind === 'point' && !address) return res.status(400).json({ error: 'Укажите адрес пункта выдачи' });
  if ((kind === 'address' || kind === 'courier') && !address) return res.status(400).json({ error: 'Укажите адрес доставки' });
  const customerComment = String(req.body.comment || '').trim().slice(0, 1000);
  // First address a customer types to their door becomes their profile default for next time.
  if (kind === 'address' || kind === 'courier') {
    if (!user.city) user.city = city;
    if (!user.address) user.address = address;
  }
  // promo codes discount goods only, never certificates
  if (giftOnly && req.body.promoCode) return res.status(400).json({ error: 'Промокоды не действуют на подарочные сертификаты' });
  const { promo, discount = 0, error: promoError } = applyPromo(store, req.body.promoCode, goodsSubtotal);
  if (promoError) return res.status(400).json({ error: promoError });
  const quote = giftOnly ? { cost: 0, text: '' } : deliveryQuote(method, goodsSubtotal - discount);
  // a certificate pays for goods and delivery, not for other certificates
  let giftCard = null;
  if (req.body.giftCode) {
    const { card, error } = findGiftCard(store, req.body.giftCode, goodsSubtotal - discount);
    if (error) return res.status(400).json({ error });
    const amount = Math.min(card.balance, goodsSubtotal - discount + quote.cost);
    if (amount <= 0) return res.status(400).json({ error: 'Сертификатом нельзя оплатить другие сертификаты' });
    giftCard = { card, amount };
  }
  if (promo) promo.uses = (promo.uses || 0) + 1;

  store.orderSeq = nextOrderNumber(store);
  const order = {
    id: crypto.randomUUID(),
    number: store.orderSeq,
    userId: user.id,
    items: lines,
    subtotal,
    ...(promo ? { promo: { code: promo.code, discount } } : {}),
    ...(giftCard ? { giftCard: { code: giftCard.card.code, amount: giftCard.amount } } : {}),
    total: subtotal - discount + quote.cost - (giftCard ? giftCard.amount : 0),
    status: 'new',
    name: user.name, phone: user.phone, email: user.email,
    delivery,
    deliveryName: method.name,
    deliveryCarrier: method.carrier,
    deliveryCost: quote.cost,
    deliveryPrice: quote.text,
    city,
    address,
    ...(customerComment ? { customerComment } : {}),
    ...(orderSource(req.body.source) ? { source: orderSource(req.body.source) } : {}),
    region: geoRegion(req.ip),
    ...(req.body.payOnline === true && paymentsEnabled() ? { payment: { method: 'online', status: 'new' } } : {}),
    createdAt: new Date().toISOString(),
  };
  store.orders.push(order);
  delete user.cart;
  order.stockTaken = false;
  const low = setOrderStatusStock(store, order, order.status);
  if (giftCard) { order.giftHeld = false; setOrderGiftHold(store, order, order.status); }
  writeStore(store);
  notifyLowStock(low);
  sendOrderConfirmationEmail(order, user);
  notifyOwnerNewOrder(order);
  // online payment: send the customer straight to YooKassa; if that fails the order stays
  // and can be paid later from the account
  if (order.payment && order.total > 0) {
    try { return res.json({ order, paymentUrl: await startPayment(order.id) }); }
    catch (e) { console.error('Оплата заказа:', e.message); return res.json({ order, paymentError: true }); }
  }
  res.json({ order });
});

const CUSTOMER_CANCELLABLE_STATUSES = ['new', 'processing'];

app.patch('/api/orders/:id/cancel', requireUser, (req, res) => {
  const store = readStore();
  const order = store.orders.find(o => o.id === req.params.id && o.userId === req.session.userId);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  if (!CUSTOMER_CANCELLABLE_STATUSES.includes(order.status)) {
    return res.status(400).json({ error: 'Этот заказ уже нельзя отменить' });
  }
  // a paid order is cancelled by the manager, who also returns the money
  if (order.paidAt) return res.status(400).json({ error: 'Заказ уже оплачен — чтобы отменить его и вернуть деньги, позвоните нам: +7 926 349-75-86' });
  order.status = 'cancelled';
  setOrderStatusStock(store, order, 'cancelled');
  setOrderGiftHold(store, order, 'cancelled');
  writeStore(store);
  notifyOwnerCancelled(order);
  res.json({ order: customerOrder(order) });
});

/* ===== Quick order (buy in one click, no account needed) ===== */
app.post('/api/quick-order', orderLimiter, customerOrderLimiter, (req, res) => {
  const { productId, qty, name, phone, size: requestedSize } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Укажите имя' });
  if (!phone || !phone.trim()) return res.status(400).json({ error: 'Укажите номер телефона' });
  if (phoneProblem(phone)) return res.status(400).json({ error: phoneProblem(phone) });
  if (req.body.consent !== true) return res.status(400).json({ error: CONSENT_ERROR });
  const store = readStore();
  const product = store.products.find(p => p.id === productId && !p.hidden);
  if (!product) return res.status(404).json({ error: 'Товар не найден' });
  if (!canOrder(product)) return res.status(400).json({ error: 'Этого товара сейчас нет в наличии' });
  const size = orderSize(product, requestedSize);
  if (size === false) return res.status(400).json({ error: 'Выберите размер' });

  const qtyNum = Math.max(1, Math.min(99, Number(qty) || 1));
  const preorder = isPreorder(product);
  const short = stockShortage(store, [{ id: product.id, qty: qtyNum, preorder }]);
  if (short) return res.status(400).json({ error: short });
  const price = unitPrice(product);
  const subtotal = price * qtyNum;
  const { promo, discount = 0, error: promoError } = applyPromo(store, req.body.promoCode, subtotal);
  if (promoError) return res.status(400).json({ error: promoError });
  if (promo) promo.uses = (promo.uses || 0) + 1;

  store.orderSeq = nextOrderNumber(store);
  const order = {
    id: crypto.randomUUID(),
    number: store.orderSeq,
    userId: null,
    quick: true,
    items: [preorder ? { id: product.id, name: product.name + PREORDER_SUFFIX, size, price, qty: qtyNum, preorder: true }
      : { id: product.id, name: product.name, size, price, qty: qtyNum }],
    subtotal,
    ...(promo ? { promo: { code: promo.code, discount } } : {}),
    total: subtotal - discount,
    status: 'new',
    name: name.trim(), phone: formatPhone(phone), email: null, city: '', address: '',
    consentAt: new Date().toISOString(),
    ...(orderSource(req.body.source) ? { source: orderSource(req.body.source) } : {}),
    region: geoRegion(req.ip),
    createdAt: new Date().toISOString(),
  };
  store.orders.push(order);
  order.stockTaken = false;
  const low = setOrderStatusStock(store, order, order.status);
  writeStore(store);
  notifyLowStock(low);
  notifyOwnerNewOrder(order);
  res.json({ order });
});

/* ===== Order-desk bot pulls new orders =====
   When the site can't reach the bot (the Russian server can't reach Railway or Telegram),
   the bot fetches orders itself: GET /api/bot/orders?after=<last order number it has>,
   authorised with the same X-Webhook-Token secret. Without `after` it only reports the
   latest number, so a freshly started bot doesn't re-send the whole history. */
app.get('/api/bot/orders', (req, res) => {
  if (!botAuthorized(req)) return res.status(403).json({ error: 'forbidden' });
  const store = readStore();
  const latest = store.orders.reduce((max, o) => Math.max(max, o.number || 0), 0);
  if (req.query.after === undefined) return res.json({ latest, orders: [] });
  let after = Math.max(0, parseInt(req.query.after, 10) || 0);
  if (after > latest) after = 0; // order numbering was reset in the admin
  const orders = store.orders
    .filter(o => o.number > after)
    .sort((a, b) => a.number - b.number)
    .slice(0, 20)
    .map(o => ({ number: o.number, fields: botOrderFields(o) }));
  res.json({ latest, orders });
});

/* ===== Contact form ===== */
app.post('/api/contact', contactLimiter, (req, res) => {
  const name = String((req.body || {}).name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 100);
  const email = String((req.body || {}).email || '').trim().slice(0, 200);
  const message = String((req.body || {}).message || '').trim().slice(0, 5000);
  if (!name) return res.status(400).json({ error: 'Укажите имя' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Укажите корректный email' });
  if (!message) return res.status(400).json({ error: 'Напишите сообщение' });
  if ((req.body || {}).consent !== true) return res.status(400).json({ error: CONSENT_ERROR });
  notifyOwnerContact({ name, email, message });
  res.json({ ok: true });
});

/* ===== Delivery methods: public list and admin editing ===== */
const publicDeliveryMethod = ({ enabled, ...m }) => m;
app.get('/api/delivery-methods', (req, res) => {
  res.json({ methods: readStore().deliveryMethods.filter(m => m.enabled).map(publicDeliveryMethod) });
});

app.get('/api/admin/delivery-methods', requireAdmin, (req, res) => {
  res.json({ methods: readStore().deliveryMethods, kinds: DELIVERY_KINDS, carriers: DELIVERY_CARRIERS });
});

app.put('/api/admin/delivery-methods', requireAdmin, (req, res) => {
  const list = Array.isArray((req.body || {}).methods) ? req.body.methods : null;
  if (!list || list.length > 30) return res.status(400).json({ error: 'Некорректный список способов доставки' });
  const methods = [];
  for (const raw of list) {
    const m = cleanDeliveryMethod(raw || {});
    if (!m) return res.status(400).json({ error: 'ID способа доставки — латинские буквы, цифры и дефис' });
    if (methods.some(x => x.id === m.id)) return res.status(400).json({ error: `ID «${m.id}» встречается дважды` });
    methods.push(m);
  }
  if (!methods.some(m => m.enabled)) return res.status(400).json({ error: 'Оставьте включённым хотя бы один способ доставки' });
  const store = readStore();
  store.deliveryMethods = methods;
  writeStore(store);
  res.json({ methods });
});

/* ===== Online payment: YooKassa =====
   Turned on by YOOKASSA_SHOP_ID and YOOKASSA_SECRET_KEY (ЮKassa → Интеграция → Ключи API).
   The customer is sent to YooKassa's page (card, SBP, SberPay…) and comes back to their
   account. Whether an order is paid is always decided by asking YooKassa itself: the webhook
   (HTTP notification to /api/payments/yookassa) only says «look at payment X», so a forged
   notification can't mark anything paid. Paid certificates are issued automatically.
   Receipts (54-ФЗ): for the self-employed YooKassa sends them to «Мой налог» by itself. */
const YK_SHOP = process.env.YOOKASSA_SHOP_ID || '';
const YK_SECRET = process.env.YOOKASSA_SECRET_KEY || '';
const YK_API = (process.env.YOOKASSA_API_URL || 'https://api.yookassa.ru/v3').replace(/\/$/, '');
const paymentsEnabled = () => !!(YK_SHOP && YK_SECRET);

async function yookassa(method, pathPart, body, idempotenceKey) {
  const res = await fetch(YK_API + pathPart, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${YK_SHOP}:${YK_SECRET}`).toString('base64'),
      'Content-Type': 'application/json',
      ...(idempotenceKey ? { 'Idempotence-Key': idempotenceKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ЮKassa ${res.status}: ${data.description || data.code || 'ошибка'}`);
  return data;
}

// Creates a payment for the order's total and returns the page to send the customer to.
async function startPayment(orderId) {
  const store = readStore();
  const order = store.orders.find(o => o.id === orderId);
  if (!order) throw new Error('Заказ не найден');
  const payment = await yookassa('POST', '/payments', {
    amount: { value: order.total.toFixed(2), currency: 'RUB' },
    capture: true,
    confirmation: { type: 'redirect', return_url: `${SITE_ORIGIN}/account?paid=${order.id}` },
    description: `Заказ №${order.number} в Two Boots`.slice(0, 128),
    metadata: { orderId: order.id, orderNumber: String(order.number) },
  }, `${order.id}-${Date.now()}`);
  const fresh = readStore();
  const o = fresh.orders.find(x => x.id === orderId);
  o.payment = { method: 'online', id: payment.id, status: payment.status, createdAt: new Date().toISOString() };
  writeStore(fresh);
  return payment.confirmation && payment.confirmation.confirmation_url;
}

// Reads the payment from YooKassa and records the result on its order (once).
async function syncPayment(paymentId) {
  const payment = await yookassa('GET', '/payments/' + encodeURIComponent(paymentId));
  const store = readStore();
  const order = store.orders.find(o => o.id === (payment.metadata || {}).orderId);
  if (!order || !order.payment || order.payment.id !== payment.id) return null;
  if (order.paidAt) return order;
  order.payment.status = payment.status;
  if (payment.status !== 'succeeded') { writeStore(store); return order; }
  const amount = Number(payment.amount && payment.amount.value);
  order.paidAt = new Date().toISOString();
  order.paidAmount = amount;
  if (order.status === 'new') order.status = 'processing';
  const codes = issueGiftCards(store, order);
  writeStore(store);
  const user = order.userId && store.users.find(u => u.id === order.userId);
  if (codes) sendGiftCodesEmail(order, (user && user.email) || order.email);
  const text = `Оплачен онлайн заказ №${order.number}: ${amount.toLocaleString('ru-RU')} ₽\nИмя: ${order.name}\nТелефон: ${order.phone}`;
  if (mailTransport) mailTransport.sendMail({ from: MAIL_FROM, to: OWNER_EMAIL, subject: `Оплачен заказ №${order.number} — Two Boots`, text })
    .catch(err => console.error('Не удалось отправить уведомление об оплате:', err.message));
  if (Math.abs(amount - order.total) > 0.01) console.warn(`Заказ №${order.number}: оплачено ${amount}, а сумма заказа ${order.total}`);
  return order;
}

app.post('/api/payments/yookassa', async (req, res) => {
  const id = req.body && req.body.object && req.body.object.id;
  res.status(200).end(); // YooKassa only needs to know it was received
  if (!paymentsEnabled() || typeof id !== 'string' || !/^[\w-]{10,60}$/.test(id)) return;
  try { await syncPayment(id); } catch (e) { console.error('Уведомление ЮKassa:', e.message); }
});

// The customer's own order: pay it (again) online
app.post('/api/orders/:id/pay', requireUser, async (req, res) => {
  if (!paymentsEnabled()) return res.status(400).json({ error: 'Онлайн-оплата сейчас недоступна' });
  const order = readStore().orders.find(o => o.id === req.params.id && o.userId === req.session.userId);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  if (order.paidAt) return res.status(400).json({ error: 'Заказ уже оплачен' });
  if (order.status === 'cancelled' || order.total <= 0) return res.status(400).json({ error: 'Этот заказ нельзя оплатить' });
  try { res.json({ url: await startPayment(order.id) }); }
  catch (e) { console.error('Оплата заказа:', e.message); res.status(502).json({ error: 'Не удалось перейти к оплате. Попробуйте ещё раз или позвоните нам.' }); }
});

// Back from YooKassa's page: check right away instead of waiting for the notification
app.get('/api/orders/:id/payment', requireUser, async (req, res) => {
  const order = readStore().orders.find(o => o.id === req.params.id && o.userId === req.session.userId);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  if (paymentsEnabled() && order.payment && order.payment.id && !order.paidAt) {
    try { await syncPayment(order.payment.id); } catch (e) { console.error('Проверка оплаты:', e.message); }
  }
  const fresh = readStore().orders.find(o => o.id === req.params.id);
  res.json({ paid: !!fresh.paidAt, status: fresh.payment ? fresh.payment.status : null, order: customerOrder(fresh) });
});

app.post('/api/gift/check', promoLimiter, (req, res) => {
  const { card, error } = findGiftCard(readStore(), (req.body || {}).code);
  if (error) return res.status(400).json({ error });
  if (!card) return res.status(400).json({ error: 'Введите код сертификата' });
  res.json(publicGiftCard(card));
});

app.post('/api/admin/orders/:id/issue-gifts', requireAdmin, (req, res) => {
  const store = readStore();
  const order = store.orders.find(o => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  if (order.status === 'cancelled') return res.status(400).json({ error: 'Заказ отменён' });
  if (order.giftCodes) return res.status(400).json({ error: 'Сертификаты по этому заказу уже выпущены' });
  if (!issueGiftCards(store, order)) return res.status(400).json({ error: 'В заказе нет сертификатов' });
  writeStore(store);
  const user = order.userId && store.users.find(u => u.id === order.userId);
  sendGiftCodesEmail(order, (user && user.email) || order.email);
  res.json({ order });
});

app.get('/api/admin/gift-cards', requireAdmin, (req, res) => {
  res.json({ giftCards: [...readStore().giftCards].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
});

app.post('/api/admin/gift-cards', requireAdmin, (req, res) => {
  const amount = Math.round(Number((req.body || {}).amount));
  if (!(amount >= 100 && amount <= 100000)) return res.status(400).json({ error: 'Номинал — от 100 до 100 000 ₽' });
  const store = readStore();
  const card = createGiftCard(store, amount, { note: String(req.body.note || '').trim().slice(0, 200) || undefined });
  writeStore(store);
  res.json({ giftCard: card });
});

// A batch of printed certificates: N cards with the same face value and terms — single-use and
// «from N ₽» if asked — that share a batch id, so they can be printed together.
app.post('/api/admin/gift-cards/batch', requireAdmin, (req, res) => {
  const body = req.body || {};
  const count = Math.round(Number(body.count));
  const amount = Math.round(Number(body.amount));
  const minOrder = Math.max(0, Math.round(Number(body.minOrder) || 0));
  if (!(count >= 1 && count <= 200)) return res.status(400).json({ error: 'Количество — от 1 до 200' });
  if (!(amount >= 100 && amount <= 100000)) return res.status(400).json({ error: 'Номинал — от 100 до 100 000 ₽' });
  if (minOrder > 10000000) return res.status(400).json({ error: 'Слишком большая минимальная сумма' });
  let expiresAt;
  if (body.expiresAt) {
    expiresAt = String(body.expiresAt);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) || expiresAt < moscowDay(new Date().toISOString())) return res.status(400).json({ error: 'Укажите дату окончания в будущем' });
  }
  const store = readStore();
  const batch = crypto.randomBytes(4).toString('hex');
  const note = String(body.note || '').trim().slice(0, 200) || `Пачка из ${count} шт.`;
  const cards = Array.from({ length: count }, (_, i) => createGiftCard(store, amount, {
    note, batch, batchNo: i + 1,
    ...(minOrder ? { minOrder } : {}), ...(body.singleUse ? { singleUse: true } : {}), ...(expiresAt ? { expiresAt } : {}),
  }));
  writeStore(store);
  res.json({ batch, giftCards: cards });
});

// The codes of a batch as a table — for a print shop that prints one design with a list of codes
// («персонализация»). «;» and a BOM, so Russian Excel opens it with columns and Cyrillic intact.
app.get('/admin/gift-cards/export.csv', requireAdmin, (req, res) => {
  const store = readStore();
  const codes = String(req.query.codes || '').split(',').map(c => c.trim()).filter(Boolean);
  const cards = req.query.batch
    ? store.giftCards.filter(g => g.batch === String(req.query.batch)).sort((a, b) => (a.batchNo || 0) - (b.batchNo || 0))
    : store.giftCards.filter(g => codes.includes(g.code));
  if (!cards.length) return res.status(404).send('Сертификаты не найдены');
  const cell = v => `"${String(v).replace(/"/g, '""')}"`;
  const rows = [['№', 'Код', 'Номинал, ₽', 'Заказ от, ₽', 'Одноразовый', 'Действует до'],
    ...cards.map((g, i) => [g.batchNo || i + 1, g.code, g.initial, g.minOrder || '', g.singleUse ? 'да' : 'нет', g.expiresAt.split('-').reverse().join('.')])];
  res.set('Cache-Control', 'no-store').type('text/csv; charset=utf-8')
    .attachment(`sertifikaty-${cards[0].initial}-${cards.length}sht-kody.csv`)
    .send('\ufeff' + rows.map(r => r.map(cell).join(';')).join('\r\n') + '\r\n');
});

// Printable certificates, one A4 (landscape) page each: /admin/gift-cards/print?batch=… or ?codes=A,B
app.get('/admin/gift-cards/print', requireAdmin, (req, res) => {
  const store = readStore();
  const codes = String(req.query.codes || '').split(',').map(c => c.trim()).filter(Boolean);
  const cards = req.query.batch
    ? store.giftCards.filter(g => g.batch === String(req.query.batch)).sort((a, b) => (a.batchNo || 0) - (b.batchNo || 0))
    : store.giftCards.filter(g => codes.includes(g.code));
  if (!cards.length) return res.status(404).send('Сертификаты не найдены');
  const rub = n => n.toLocaleString('ru-RU').replace(/ /g, ' ');
  const query = req.query.batch ? 'batch=' + encodeURIComponent(String(req.query.batch)) : 'codes=' + encodeURIComponent(codes.join(','));
  const csvHref = '/admin/gift-cards/export.csv?' + query;
  const fileBase = `sertifikaty-${cards[0].initial}-${cards.length}sht`;
  const date = d => d.split('-').reverse().join('.');
  const mark = `<svg viewBox="0 0 100 100"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M12 40 C 30 18, 48 18, 50 38 C 52 58, 70 58, 88 36" stroke="#0F161D" stroke-width="9"/><path d="M12 62 C 30 84, 48 84, 50 64 C 52 44, 70 44, 88 66" stroke="#FF4B2B" stroke-width="9"/><circle cx="12" cy="40" r="5.5" fill="#0F161D"/><circle cx="88" cy="66" r="5.5" fill="#FF4B2B"/></g></svg>`;
  const page = g => {
    const terms = [
      g.minOrder ? `Действует при заказе от <b>${rub(g.minOrder)} ₽</b>` : '',
      g.singleUse ? 'Одноразовый: используется в одном заказе, вся сумма списывается сразу' : 'Можно тратить частями',
      'Оплачивает товары и доставку, на деньги не обменивается',
    ].filter(Boolean);
    return `<section class="card">
  <div class="left">
    <div class="brand"><div class="m">${mark}</div><div class="word"><span class="cap">T</span><span class="low">w</span><span class="cap acc">O</span> <span class="low">b</span><span class="cap acc">OO</span><span class="low">ts</span></div><small>www.two-boots.ru</small></div>
    <div class="kicker">Подарочный сертификат${g.batchNo ? ` <span class="no">№ ${String(g.batchNo).padStart(2, '0')}</span>` : ''}</div>
    <div class="sum">${rub(g.initial)}<span>₽</span></div>
    <div class="lead">на покупку в Two Boots — чемоданы для коньков, скакалки и экипировка для фигуристов</div>
    <div class="fields">
      <div class="f code"><label>Код сертификата</label><div class="v">${escHtml(g.code)}</div></div>
      <div class="f"><label>Действует до</label><div class="v d">${date(g.expiresAt)}</div></div>
    </div>
    <ul class="terms">${terms.map(t => `<li>${t}</li>`).join('')}</ul>
    <div class="steps"><b>Как воспользоваться:</b> выберите товары на <b>two-boots.ru</b> и при оформлении заказа введите код в поле «Подарочный сертификат».</div>
  </div>
  <div class="right"><div class="blob"></div><div class="ribbon">Подарок фигуристу</div><img src="/images/certificate-suitcases.png" alt=""><div class="caption"><b>Алюминиевые чемоданы Two Boots</b> · M и XL</div></div>
</section>`;
  };
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Сертификаты (${cards.length} шт.) — Two Boots</title>
<link href="https://fonts.googleapis.com/css2?family=Unbounded:wght@500;700;800;900&family=Manrope:wght@500;600;700;800&display=swap" rel="stylesheet">
<style>
@page{size:297mm 210mm;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:#fff;color:#0F161D;font-family:Manrope,Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sheet{width:297mm;height:210mm;position:relative;page-break-after:always;break-after:page;overflow:hidden}
.sheet:last-child{page-break-after:auto;break-after:auto}
.card{position:absolute;inset:8mm;border-radius:6mm;overflow:hidden;display:grid;grid-template-columns:1fr 112mm;background:#F3F6F8}
.left{padding:12mm 12mm 11mm 14mm;display:flex;flex-direction:column;gap:4.6mm;background:#fff;position:relative}
.left::after{content:'';position:absolute;left:0;top:0;bottom:0;width:4mm;background:#FF4B2B}
.brand{display:flex;align-items:center;gap:2.5mm}.brand .m{width:11mm;height:11mm}.brand svg{width:100%;height:100%}
.word{font-family:Unbounded,Arial,sans-serif;font-size:7.5mm;white-space:nowrap}.cap{font-weight:800}.low{font-weight:500}.acc{color:#FF4B2B}
.brand small{margin-left:auto;font-size:3.4mm;font-weight:700;color:#5a6873}
.kicker{font-family:Unbounded,Arial,sans-serif;font-weight:700;font-size:5.2mm;letter-spacing:.16em;text-transform:uppercase;color:#FF4B2B;margin-top:2mm}
.kicker .no{color:#9aa6af;letter-spacing:.06em;margin-left:2mm}
.sum{font-family:Unbounded,Arial,sans-serif;font-weight:900;font-size:32mm;line-height:.9;letter-spacing:-.03em;white-space:nowrap}
.sum span{font-size:19mm;font-weight:800;margin-left:2mm}
.lead{font-size:4.6mm;font-weight:600;line-height:1.35;color:#3d4954;max-width:135mm}
.fields{display:grid;grid-template-columns:1.35fr 1fr;gap:6mm;margin-top:2mm}
.f{display:flex;flex-direction:column;gap:1.4mm}.f label{font-size:2.9mm;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:#7b8893}
.f .v{font-family:'Courier New',monospace;font-weight:700;font-size:6.2mm;letter-spacing:.06em;padding:2.2mm 3mm;border:.45mm dashed #FF4B2B;border-radius:2mm;white-space:nowrap}
.f .v.d{border:0;border-bottom:.35mm solid #0F161D;border-radius:0;padding-left:0;font-family:Manrope,Arial,sans-serif;font-size:5.2mm}
.terms{list-style:none;display:flex;flex-direction:column;gap:1.4mm;font-size:3.5mm;font-weight:600;color:#3d4954;margin-top:1mm}
.terms li::before{content:'';display:inline-block;width:1.8mm;height:1.8mm;border-radius:50%;background:#FF4B2B;margin-right:2.2mm;vertical-align:.5mm}
.terms b{color:#0F161D}
.steps{margin-top:auto;font-size:3.3mm;font-weight:600;line-height:1.4;color:#3d4954}.steps b{color:#0F161D}
.right{position:relative;overflow:hidden;background:radial-gradient(120% 80% at 50% 60%,#fff 0%,#F3F6F8 55%,#E7ECF0 100%);display:flex;align-items:center;justify-content:center}
.right img{width:122mm;height:122mm;margin-top:4mm;object-fit:contain;position:relative;z-index:1}
.blob{position:absolute;width:92mm;height:92mm;border-radius:50%;background:#FF4B2B;opacity:.10;top:50%;left:50%;transform:translate(-50%,-46%)}
.ribbon{position:absolute;top:10mm;right:10mm;z-index:2;background:#0F161D;color:#fff;font-family:Unbounded,Arial,sans-serif;font-weight:700;font-size:3.6mm;padding:2.6mm 4.5mm;border-radius:999px}
.caption{position:absolute;bottom:10mm;left:0;right:0;text-align:center;font-size:3.6mm;font-weight:700;color:#3d4954;z-index:2}
.caption b{font-family:Unbounded,Arial,sans-serif;font-weight:700;color:#0F161D}
.bar{position:sticky;top:0;z-index:5;background:#0F161D;color:#fff;padding:10px 16px;font:600 14px Arial,sans-serif;display:flex;gap:14px;align-items:center}
.bar button{font:700 14px Arial,sans-serif;padding:8px 16px;border-radius:999px;border:0;background:#FF4B2B;color:#fff;cursor:pointer}
@media screen{body{background:#cfd6dc}.sheet{margin:12px auto;box-shadow:0 2px 12px rgba(0,0,0,.2);background:#fff}}
@media print{.bar{display:none}}
</style></head><body>
<div class="bar"><button onclick="print()">Печать</button><button id="pdfBtn" type="button">Скачать PDF</button><a href="${csvHref}" download>Скачать коды (CSV)</a><span id="pdfMsg">${cards.length} шт. · A4 альбомная, по одному на лист. PDF — готовый файл для типографии.</span></div>
${cards.map(g => `<div class="sheet">${page(g)}</div>`).join('\n')}
<script src="/vendor/html2canvas-1.4.1.min.js"></script>
<script src="/vendor/jspdf-2.5.1.umd.min.js"></script>
<script>
// A ready file for the print shop: every sheet drawn at 300 dpi into one A4-landscape PDF
document.getElementById('pdfBtn').addEventListener('click', async () => {
  const btn = document.getElementById('pdfBtn'), msg = document.getElementById('pdfMsg');
  if (!window.html2canvas || !window.jspdf) { msg.textContent = 'Не загрузились библиотеки для PDF — проверьте интернет и обновите страницу'; return; }
  btn.disabled = true;
  try {
    await document.fonts.ready;
    const sheets = [...document.querySelectorAll('.sheet')];
    const pdf = new window.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4', compress: true });
    for (let i = 0; i < sheets.length; i++) {
      msg.textContent = 'Готовлю PDF: ' + (i + 1) + ' из ' + sheets.length + '…';
      const canvas = await html2canvas(sheets[i], { scale: 300 / 96, backgroundColor: '#ffffff', useCORS: true, logging: false });
      if (i) pdf.addPage('a4', 'landscape');
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 297, 210, undefined, 'FAST');
    }
    pdf.save(${JSON.stringify(fileBase)} + '.pdf');
    msg.textContent = 'Готово: файл ' + ${JSON.stringify(fileBase)} + '.pdf сохранён в «Загрузки»';
  } catch (e) { msg.textContent = 'Не получилось сделать PDF: ' + e.message; }
  btn.disabled = false;
});
</script>
</body></html>`);
});

app.patch('/api/admin/gift-cards/:code', requireAdmin, (req, res) => {
  const store = readStore();
  const card = store.giftCards.find(g => g.code === req.params.code);
  if (!card) return res.status(404).json({ error: 'Сертификат не найден' });
  if (typeof (req.body || {}).active === 'boolean') card.active = req.body.active;
  writeStore(store);
  res.json({ giftCard: card });
});

/* ===== Admin: orders ===== */
const ORDER_STATUSES = ['new', 'processing', 'shipped', 'completed', 'cancelled'];

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const store = readStore();
  const orders = [...store.orders]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map(o => {
      const user = store.users.find(u => u.id === o.userId);
      return { ...o, email: user ? user.email : null };
    });
  res.json({ orders });
});

app.patch('/api/admin/orders/:id', requireAdmin, (req, res) => {
  const { status, comment, trackNumber, trackCarrier } = req.body || {};
  if (status !== undefined && !ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Некорректный статус' });
  const store = readStore();
  const order = store.orders.find(o => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Заказ не найден' });
  let changed = status !== undefined && order.status !== status;
  let low = [];
  if (status !== undefined) { low = setOrderStatusStock(store, order, status); setOrderGiftHold(store, order, status); order.status = status; }
  // A new tracking number marks the order as shipped and tells the customer (with the number).
  if (trackNumber !== undefined) {
    const number = String(trackNumber).replace(/\s+/g, '').slice(0, 60);
    if (number && !/^[A-Za-z0-9-]+$/.test(number)) return res.status(400).json({ error: 'Трек-номер: только буквы, цифры и дефис' });
    if (trackCarrier !== undefined) order.deliveryCarrier = DELIVERY_CARRIERS[trackCarrier] ? trackCarrier : 'other';
    if (!number) { delete order.trackNumber; delete order.trackUrl; }
    else if (number !== order.trackNumber) {
      order.trackNumber = number;
      order.trackUrl = trackingUrl(order.deliveryCarrier, number);
      if (order.status === 'new' || order.status === 'processing' || order.status === 'shipped') { order.status = 'shipped'; changed = true; }
    }
  }
  // Internal manager note — never sent to the customer (see customerOrder()).
  if (comment !== undefined) {
    const text = String(comment).trim().slice(0, 1000);
    if (text) order.comment = text;
    else delete order.comment;
  }
  // when an order was shipped / completed: the review request is timed from these
  if (changed && ['shipped', 'completed'].includes(order.status) && !order[order.status + 'At']) {
    order[order.status + 'At'] = new Date().toISOString();
  }
  writeStore(store);
  notifyLowStock(low);
  if (changed) {
    const user = order.userId && store.users.find(u => u.id === order.userId);
    sendOrderStatusEmail(order, (user && user.email) || order.email);
  }
  res.json({ order });
});

app.delete('/api/admin/orders/:id', requireSuperAdmin, (req, res) => {
  const store = readStore();
  const idx = store.orders.findIndex(o => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Заказ не найден' });
  store.orders.splice(idx, 1);
  writeStore(store);
  res.json({ ok: true });
});

// Deletes every order and resets the order-number counter — for clearing out test orders
// before going live, so the next real order starts again at №ORDER_NUMBER_START.
app.delete('/api/admin/orders', requireSuperAdmin, (req, res) => {
  const store = readStore();
  store.orders = [];
  store.orderSeq = 0;
  writeStore(store);
  res.json({ ok: true });
});

/* ===== Admin: backup ===== */
// Super-admin only: the store holds password hashes of admins and customers.
/* ===== Admin: sales statistics ===== */
// Figures for the admin dashboard over the last N days (Moscow calendar days), compared with the
// N days before. Cancelled orders are counted separately and never add to revenue.
const moscowDay = iso => new Date(new Date(iso).getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10);

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const days = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const { orders, users, products: catalog, categories } = readStore();
  const today = moscowDay(new Date().toISOString());
  const dayList = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - i);
    dayList.push(d.toISOString().slice(0, 10));
  }
  const from = dayList[0];
  const prevFromDate = new Date(from + 'T00:00:00Z');
  prevFromDate.setUTCDate(prevFromDate.getUTCDate() - days);
  const prevFrom = prevFromDate.toISOString().slice(0, 10);

  const inPeriod = orders.filter(o => moscowDay(o.createdAt) >= from);
  const inPrev = orders.filter(o => { const d = moscowDay(o.createdAt); return d >= prevFrom && d < from; });
  const live = list => list.filter(o => o.status !== 'cancelled');
  const summary = list => {
    const ok = live(list);
    const revenue = ok.reduce((s, o) => s + o.total, 0);
    const paid = ok.filter(o => o.paidAt);
    const repeat = ok.filter(isRepeatOrder);
    return {
      orders: ok.length, revenue, avgCheck: ok.length ? Math.round(revenue / ok.length) : 0, cancelled: list.length - ok.length,
      paidOnline: paid.length, paidOnlineSum: paid.reduce((s, o) => s + o.total, 0),
      repeatOrders: repeat.length, repeatRevenue: repeat.reduce((s, o) => s + o.total, 0),
      items: ok.reduce((s, o) => s + o.items.reduce((n, it) => n + it.qty, 0), 0),
    };
  };
  // A repeat order: the same customer (account, or phone for one-click orders) ordered before
  const customerKey = o => o.userId || String(o.phone || '').replace(/\D/g, '').slice(-10) || null;
  const firstOrderAt = {};
  orders.filter(o => o.status !== 'cancelled').forEach(o => {
    const k = customerKey(o);
    if (k && (!firstOrderAt[k] || o.createdAt < firstOrderAt[k])) firstOrderAt[k] = o.createdAt;
  });
  const isRepeatOrder = o => { const k = customerKey(o); return !!k && firstOrderAt[k] < o.createdAt; };

  const byDay = Object.fromEntries(dayList.map(d => [d, { date: d, orders: 0, revenue: 0 }]));
  live(inPeriod).forEach(o => { const b = byDay[moscowDay(o.createdAt)]; if (b) { b.orders++; b.revenue += o.total; } });

  const products = {};
  live(inPeriod).forEach(o => o.items.forEach(it => {
    const p = products[it.id] || (products[it.id] = { id: it.id, name: it.name, qty: 0, revenue: 0 });
    p.qty += it.qty; p.revenue += it.price * it.qty;
  }));
  const byCategory = {};
  live(inPeriod).forEach(o => o.items.forEach(it => {
    const p = catalog.find(x => x.id === it.id);
    const cat = String(it.id).startsWith('gift-') ? 'gift' : p && categories[p.cat] ? p.cat : 'other';
    const c = byCategory[cat] || (byCategory[cat] = { cat, label: cat === 'gift' ? 'Подарочные сертификаты' : categories[cat] || 'Другое', qty: 0, revenue: 0 });
    c.qty += it.qty; c.revenue += it.price * it.qty;
  }));
  const promos = {};
  live(inPeriod).filter(o => o.promo).forEach(o => {
    const p = promos[o.promo.code] || (promos[o.promo.code] = { code: o.promo.code, orders: 0, discount: 0, revenue: 0 });
    p.orders++; p.discount += o.promo.discount; p.revenue += o.total;
  });
  const count = (list, key) => list.reduce((acc, o) => { const k = key(o); if (k) acc[k] = (acc[k] || 0) + 1; return acc; }, {});

  res.json({
    days, from, to: today,
    current: summary(inPeriod),
    previous: summary(inPrev),
    byDay: dayList.map(d => byDay[d]),
    topProducts: Object.values(products).sort((a, b) => b.revenue - a.revenue).slice(0, 10),
    categories: Object.values(byCategory).sort((a, b) => b.revenue - a.revenue),
    cities: Object.values(live(inPeriod).reduce((acc, o) => {
      // "г. москва ", "Москва" and "МОСКВА" are one city
      const name = String(o.city || '').replace(/^\s*(г\.?|город)\s+/i, '').trim().toLowerCase().replace(/ё/g, 'е');
      if (!name) return acc;
      const row = acc[name] || (acc[name] = { city: name.replace(/(^|[\s-])\S/g, ch => ch.toUpperCase()), orders: 0, revenue: 0 });
      row.orders++; row.revenue += o.total;
      return acc;
    }, {})).sort((a, b) => b.orders - a.orders || b.revenue - a.revenue).slice(0, 15),
    promos: Object.values(promos).sort((a, b) => b.orders - a.orders),
    delivery: count(live(inPeriod), o => o.quick ? 'quick' : deliveryLabel(o)),
    statuses: count(inPeriod, o => o.status),
    newCustomers: users.filter(u => u.createdAt && moscowDay(u.createdAt) >= from).length,
  });
});

/* ===== Visitor counter =====
   The site's own count for the admin: unique visitors and page views per (Moscow) day, pages,
   traffic sources, devices and who is on the site right now. The storefront sends a beacon per
   page shown and a ping every minute while the tab is open. No cookies and no IPs on disk:
   a visitor is a hash of IP + browser with a salt that changes every day, so nobody can be
   followed from one day to the next. Kept in DATA_DIR/visits.json, saved once a minute. */
const VISITS_FILE = path.join(DATA_DIR, 'visits.json');
const VISIT_DAYS_KEPT = 400;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|preview|monitor|curl|wget|python|java\//i;
const MOBILE_UA = /mobi|android|iphone|ipad|ipod/i;

function loadVisits() {
  try {
    const v = JSON.parse(fs.readFileSync(VISITS_FILE, 'utf8'));
    if (v && v.days && v.today) return v;
  } catch (e) { /* first start or unreadable — start empty */ }
  return { days: {}, today: { day: '', salt: '', seen: [] } };
}
const visits = loadVisits();
let visitorsSeenToday = new Set(visits.today.seen);
// Funnel stages reached today, per stage: the visitor hashes, so each person counts once a day
let funnelSeenToday = Object.fromEntries(Object.entries(visits.today.funnel || {}).map(([k, list]) => [k, new Set(list)]));
const FUNNEL_STAGES = ['product', 'cart', 'checkout'];
function reachFunnel(stats, visitor, stage) {
  const seen = funnelSeenToday[stage] || (funnelSeenToday[stage] = new Set());
  if (seen.has(visitor)) return;
  seen.add(visitor);
  stats.funnel = stats.funnel || {};
  stats.funnel[stage] = (stats.funnel[stage] || 0) + 1;
  if (!visits.funnelSince) visits.funnelSince = visits.today.day;
}
const onlineNow = new Map(); // visitor hash → last activity, ms
let visitsDirty = false;

function saveVisits() {
  if (!visitsDirty) return;
  visits.today.seen = [...visitorsSeenToday];
  visits.today.funnel = Object.fromEntries(Object.entries(funnelSeenToday).map(([k, set]) => [k, [...set]]));
  const tmp = VISITS_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(visits));
    fs.renameSync(tmp, VISITS_FILE);
    visitsDirty = false;
  } catch (e) { console.error('Не удалось сохранить счётчик посетителей:', e.message); }
}
setInterval(saveVisits, 60 * 1000).unref();
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { saveVisits(); process.exit(0); });
}

function visitDay() {
  const day = moscowDay(new Date().toISOString());
  if (visits.today.day !== day) {
    visits.today = { day, salt: crypto.randomBytes(16).toString('hex'), seen: [], funnel: {} };
    visitorsSeenToday = new Set();
    funnelSeenToday = {};
    const oldest = new Date(Date.now() - VISIT_DAYS_KEPT * 86400000).toISOString().slice(0, 10);
    for (const d of Object.keys(visits.days)) if (d < oldest) delete visits.days[d];
  }
  return visits.days[day] || (visits.days[day] = { views: 0, visitors: 0, pages: {}, sources: {}, devices: {} });
}

// Where a visitor came from, by the referring site's host
function visitSource(ref) {
  let host = '';
  try { host = new URL(String(ref)).hostname.replace(/^www\./, ''); } catch (e) { return 'direct'; }
  if (!host || host.endsWith('two-boots.ru')) return 'direct';
  if (/(^|\.)yandex\.|(^|\.)ya\.ru$/.test(host)) {
    try { if (/^\/(maps|profile|sprav)/.test(new URL(String(ref)).pathname)) return 'yandex_maps'; } catch (e) {}
    return 'yandex';
  }
  if (/(^|\.)google\./.test(host)) return 'google';
  if (/(^|\.)(vk\.com|vk\.ru|vkontakte\.ru)$/.test(host)) return 'vk';
  if (/(^|\.)(t\.me|telegram\.org|web\.telegram\.org)$/.test(host)) return 'telegram';
  if (/(^|\.)(avito\.ru)$/.test(host)) return 'avito';
  return host.slice(0, 60);
}

// Where a visit came from: ad and campaign tags in the landing URL win over the referrer.
// yclid (or a Yandex utm_source with a paid utm_medium) is Yandex Direct; any other utm_source
// is shown as a campaign of its own, e.g. "utm:vk_post" for ?utm_source=vk_post.
function trafficSource(ref, landing) {
  let q = null;
  try { q = new URL(String(landing || '/'), SITE_ORIGIN).searchParams; } catch (e) { /* bad URL: referrer only */ }
  if (q) {
    const src = (q.get('utm_source') || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40);
    const medium = (q.get('utm_medium') || '').toLowerCase();
    if (q.has('yclid') || (/yandex|direct/.test(src) && /cpc|ppc|cpm|paid|ads?$/.test(medium))) return 'yandex_ads';
    if (q.has('gclid')) return 'google_ads';
    if (/maps|business|sprav/.test(src)) return 'yandex_maps';
    if (src) return 'utm:' + src;
  }
  return visitSource(ref);
}
const TRAFFIC_SOURCE_LABELS = { direct: 'Прямые заходы и закладки', yandex: 'Поиск Яндекса', yandex_ads: 'Яндекс Директ (реклама)',
  yandex_maps: 'Яндекс Карты / Бизнес', google: 'Google', google_ads: 'Google Реклама', vk: 'ВКонтакте', telegram: 'Telegram', avito: 'Авито' };
function trafficSourceLabel(key) {
  if (!key) return 'не известно';
  if (TRAFFIC_SOURCE_LABELS[key]) return TRAFFIC_SOURCE_LABELS[key];
  return key.startsWith('utm:') ? 'Метка: ' + key.slice(4) : key;
}
// The source the storefront remembered for this buyer (last non-direct visit within 30 days)
function orderSource(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  return trafficSource(String(raw.ref || '').slice(0, 500), String(raw.landing || '/').slice(0, 500));
}

/* IP → region, for "where visitors and buyers are". The table (data/geoip-v4.bin.gz, made by
   tools/build-geoip.py from DB-IP Lite) keeps Russia by region and other countries by country.
   Only the region is kept; the IP itself is never stored. IPv6 and unknown ranges give ''. */
const GEO = (() => {
  try {
    const buf = require('zlib').gunzipSync(fs.readFileSync(path.join(__dirname, 'data', 'geoip-v4.bin.gz')));
    const headLen = buf.readUInt32LE(0);
    const { labels } = JSON.parse(buf.subarray(4, 4 + headLen).toString('utf8'));
    const off = 4 + headLen, n = (buf.length - off) / 6;
    const starts = new Uint32Array(n), ids = new Uint16Array(n);
    for (let i = 0; i < n; i++) { starts[i] = buf.readUInt32LE(off + 4 * i); ids[i] = buf.readUInt16LE(off + 4 * n + 2 * i); }
    return { labels, starts, ids };
  } catch (e) { console.error('Таблица регионов по IP не загружена:', e.message); return null; }
})();
function geoRegion(ip) {
  const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip || ''));
  if (!GEO || !m) return '';
  const v = ((+m[1] * 256 + +m[2]) * 256 + +m[3]) * 256 + +m[4];
  let lo = 0, hi = GEO.starts.length - 1, found = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (GEO.starts[mid] <= v) { found = mid; lo = mid + 1; } else hi = mid - 1; }
  const label = found < 0 ? '' : GEO.labels[GEO.ids[found]];
  return label === 'ZZ' ? '' : label;
}
const countryNames = new Intl.DisplayNames(['ru'], { type: 'region' });
function geoRegionLabel(key) {
  if (!key) return 'Не определено';
  if (key === 'RU:') return 'Россия (регион не известен)';
  if (key.startsWith('RU:')) return key.slice(3);
  try { return countryNames.of(key) || key; } catch (e) { return key; }
}

// Page key: the path, plus the category for catalog pages; search text is never stored
function visitPage(raw) {
  let u;
  try { u = new URL(String(raw || '/'), 'https://www.two-boots.ru'); } catch (e) { return null; }
  if (u.origin !== 'https://www.two-boots.ru' || u.pathname.startsWith('/admin') || u.pathname.startsWith('/api/')) return null;
  const cat = u.pathname === '/catalog' && u.searchParams.get('cat');
  return (u.pathname + (cat ? '?cat=' + cat : '')).slice(0, 120);
}

const hitLimiter = limiter(120, 1, 'Слишком много запросов');
app.post('/api/hit', hitLimiter, (req, res) => {
  res.status(204).end();
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT_UA.test(ua) || (req.session && req.session.isAdmin)) return;
  const body = req.body || {};
  const stats = visitDay();
  const visitor = crypto.createHash('sha256').update(visits.today.salt + '|' + req.ip + '|' + ua).digest('hex').slice(0, 20);
  onlineNow.set(visitor, Date.now());
  if (body.event === 'cart' || body.event === 'checkout') { reachFunnel(stats, visitor, body.event); visitsDirty = true; return; }
  if (body.ping) return;
  const page = visitPage(body.path);
  if (!page) return;
  if (page.startsWith('/product/')) reachFunnel(stats, visitor, 'product');
  stats.views++;
  stats.pages[page] = (stats.pages[page] || 0) + 1;
  if (!visitorsSeenToday.has(visitor)) {
    visitorsSeenToday.add(visitor);
    stats.visitors++;
    const device = MOBILE_UA.test(ua) ? 'mobile' : 'desktop';
    stats.devices[device] = (stats.devices[device] || 0) + 1;
    const source = trafficSource(body.ref, body.path);
    stats.sources[source] = (stats.sources[source] || 0) + 1;
    const region = geoRegion(req.ip);
    stats.regions = stats.regions || {};
    stats.regions[region] = (stats.regions[region] || 0) + 1;
  }
  visitsDirty = true;
});

function visitorsOnline() {
  const cutoff = Date.now() - ONLINE_WINDOW_MS;
  for (const [k, t] of onlineNow) if (t < cutoff) onlineNow.delete(k);
  return onlineNow.size;
}

// Human names for page keys in the admin: products and articles by title
function visitPageLabel(key, store) {
  const titles = { '/': 'Главная', '/catalog': 'Каталог', '/about': 'О нас', '/contact': 'Контакты', '/delivery': 'Доставка и оплата',
    '/privacy': 'Политика конфиденциальности', '/consent': 'Согласие на обработку данных', '/blog': 'Статьи', '/reviews': 'Отзывы', '/cart': 'Корзина', '/account': 'Личный кабинет' };
  if (titles[key]) return titles[key];
  const [p, q] = key.split('?cat=');
  if (p === '/catalog' && q) return 'Каталог: ' + (store.categories[q] || q);
  const product = p.startsWith('/product/') && store.products.find(x => x.id === decodeURIComponent(p.slice(9)));
  if (product) return product.name;
  const article = p.startsWith('/blog/') && (store.articles || []).find(a => a.slug === decodeURIComponent(p.slice(6)));
  if (article) return article.title;
  return key;
}

app.get('/api/admin/visitors-now', requireAdmin, (req, res) => {
  const today = visits.days[moscowDay(new Date().toISOString())] || { views: 0, visitors: 0 };
  res.json({ online: visitorsOnline(), today: { visitors: today.visitors, views: today.views } });
});

app.get('/api/admin/visits', requireAdmin, (req, res) => {
  const days = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const store = readStore();
  const today = moscowDay(new Date().toISOString());
  const dayList = [];
  for (let i = 2 * days - 1; i >= 0; i--) {
    const d = new Date(today + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - i);
    dayList.push(d.toISOString().slice(0, 10));
  }
  const prevDays = dayList.slice(0, days), curDays = dayList.slice(days);
  const sum = (list, key) => list.reduce((s, d) => s + ((visits.days[d] || {})[key] || 0), 0);
  const merge = key => {
    const acc = {};
    curDays.forEach(d => Object.entries((visits.days[d] || {})[key] || {}).forEach(([k, n]) => { acc[k] = (acc[k] || 0) + n; }));
    return acc;
  };
  const periodOrders = store.orders.filter(o => o.status !== 'cancelled' && moscowDay(o.createdAt) >= curDays[0]);
  const orders = periodOrders.length;
  const visitors = sum(curDays, 'visitors');
  // visitors, orders and revenue per source; orders from before sources were recorded show as "unknown"
  const bySource = {};
  Object.entries(merge('sources')).forEach(([k, n]) => { bySource[k] = { source: k, visitors: n, orders: 0, revenue: 0 }; });
  periodOrders.forEach(o => {
    const k = o.source || 'unknown';
    const row = bySource[k] || (bySource[k] = { source: k, visitors: 0, orders: 0, revenue: 0 });
    row.orders++; row.revenue += o.total;
  });
  // visitors, orders and revenue per region (by IP); regions are counted from the day this started
  const byRegion = {};
  Object.entries(merge('regions')).forEach(([k, n]) => { byRegion[k] = { region: k, visitors: n, orders: 0, revenue: 0 }; });
  periodOrders.filter(o => o.region !== undefined).forEach(o => {
    const row = byRegion[o.region] || (byRegion[o.region] = { region: o.region, visitors: 0, orders: 0, revenue: 0 });
    row.orders++; row.revenue += o.total;
  });
  // the funnel only counts days since it started, so the visitor count is taken from the same days
  const funnelDays = curDays.filter(d => visits.funnelSince && d >= visits.funnelSince);
  const funnelStage = stage => funnelDays.reduce((s, d) => s + (((visits.days[d] || {}).funnel || {})[stage] || 0), 0);
  res.json({
    days,
    online: visitorsOnline(),
    since: Object.keys(visits.days).sort()[0] || null,
    current: { visitors, views: sum(curDays, 'views'), orders, conversion: visitors ? orders / visitors : 0 },
    previous: { visitors: sum(prevDays, 'visitors'), views: sum(prevDays, 'views') },
    byDay: curDays.map(d => ({ date: d, visitors: (visits.days[d] || {}).visitors || 0, views: (visits.days[d] || {}).views || 0 })),
    pages: Object.entries(merge('pages')).sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([key, views]) => ({ key, label: visitPageLabel(key, store), views })),
    sources: Object.values(bySource).sort((a, b) => b.visitors - a.visitors || b.orders - a.orders)
      .map(r => ({ ...r, label: r.source === 'unknown' ? 'Не известно (заказы до учёта источников)' : trafficSourceLabel(r.source) })),
    regions: Object.values(byRegion).sort((a, b) => b.visitors - a.visitors || b.orders - a.orders)
      .map(r => ({ ...r, label: geoRegionLabel(r.region) })),
    funnel: visits.funnelSince ? {
      since: visits.funnelSince,
      visitors: funnelDays.reduce((s, d) => s + ((visits.days[d] || {}).visitors || 0), 0),
      product: funnelStage('product'), cart: funnelStage('cart'), checkout: funnelStage('checkout'),
      orders: periodOrders.filter(o => moscowDay(o.createdAt) >= visits.funnelSince).length,
    } : null,
    devices: merge('devices'),
  });
});

/* ===== Admin: ad spend and payback =====
   The owner enters what each channel cost (a Direct bill, a blogger's fee); the admin sets it
   against the visitors, orders and revenue that channel brought. A channel is a traffic source
   key (yandex_ads, vk, utm:blog_anna …) or a promo code (promo:ANNA10) for bloggers who give
   a code instead of a link. */
const AD_CHANNEL = /^(yandex_ads|yandex_maps|google_ads|vk|telegram|avito|other|utm:[a-z0-9_.-]{1,40}|promo:[A-Z0-9_-]{2,30})$/;
function adChannelLabel(ch) {
  if (ch === 'other') return 'Другое';
  if (ch.startsWith('promo:')) return 'Промокод ' + ch.slice(6);
  return trafficSourceLabel(ch);
}
function moscowDayList(days, endDay) {
  const end = endDay || moscowDay(new Date().toISOString());
  const list = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(end + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - i);
    list.push(d.toISOString().slice(0, 10));
  }
  return list;
}
app.get('/api/admin/ad-spend', requireAdmin, (req, res) => {
  const days = [7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const store = readStore();
  const dayList = moscowDayList(days), from = dayList[0];
  const entries = (store.adSpend || []).filter(e => e.date >= from).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  const orders = store.orders.filter(o => o.status !== 'cancelled' && moscowDay(o.createdAt) >= from);
  const visitorsBySource = {};
  dayList.forEach(d => Object.entries((visits.days[d] || {}).sources || {}).forEach(([k, n]) => { visitorsBySource[k] = (visitorsBySource[k] || 0) + n; }));
  const byChannel = {};
  entries.forEach(e => { (byChannel[e.channel] = byChannel[e.channel] || { channel: e.channel, spend: 0 }).spend += e.amount; });
  const channels = Object.values(byChannel).map(c => {
    const mine = c.channel.startsWith('promo:')
      ? orders.filter(o => o.promo && o.promo.code === c.channel.slice(6))
      : orders.filter(o => o.source === c.channel);
    const revenue = mine.reduce((s, o) => s + o.total, 0);
    const visitors = c.channel.startsWith('promo:') ? null : visitorsBySource[c.channel] || 0;
    return {
      ...c, label: adChannelLabel(c.channel), visitors, orders: mine.length, revenue,
      costPerOrder: mine.length ? Math.round(c.spend / mine.length) : null,
      costPerVisitor: visitors ? Math.round(c.spend / visitors) : null,
      drr: revenue ? c.spend / revenue : null, // доля рекламных расходов в выручке
    };
  }).sort((a, b) => b.spend - a.spend);
  const spend = entries.reduce((s, e) => s + e.amount, 0);
  const revenue = orders.reduce((s, o) => s + o.total, 0);
  res.json({ days, from, entries: entries.map(e => ({ ...e, label: adChannelLabel(e.channel) })), channels,
    total: { spend, revenue, orders: orders.length, drr: revenue ? spend / revenue : null } });
});
app.post('/api/admin/ad-spend', requireAdmin, (req, res) => {
  const { date, note } = req.body || {};
  const amount = Math.round(Number(req.body && req.body.amount));
  let channel = String((req.body && req.body.channel) || '').trim();
  if (/^utm:/i.test(channel)) channel = 'utm:' + channel.slice(4).toLowerCase();
  if (/^promo:/i.test(channel)) channel = 'promo:' + channel.slice(6).toUpperCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || Number.isNaN(Date.parse(date))) return res.status(400).json({ error: 'Укажите дату' });
  if (!AD_CHANNEL.test(channel)) return res.status(400).json({ error: 'Выберите канал: метка — латиницей, например utm:blog_anna' });
  if (!(amount > 0 && amount <= 10000000)) return res.status(400).json({ error: 'Сумма — целое число рублей больше нуля' });
  const store = readStore();
  const entry = { id: crypto.randomUUID(), date, channel, amount, note: String(note || '').trim().slice(0, 200), createdAt: new Date().toISOString() };
  (store.adSpend = store.adSpend || []).push(entry);
  writeStore(store);
  res.json({ entry });
});
app.delete('/api/admin/ad-spend/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const before = (store.adSpend || []).length;
  store.adSpend = (store.adSpend || []).filter(e => e.id !== req.params.id);
  if (store.adSpend.length === before) return res.status(404).json({ error: 'Запись не найдена' });
  writeStore(store);
  res.json({ ok: true });
});

/* ===== Morning summary for the order bot =====
   The order bot on Railway asks for yesterday's figures each morning and sends them to the
   owner in Telegram (the site's server can't reach Telegram itself). Same secret as orders. */
function botAuthorized(req) {
  const token = Buffer.from(String(req.get('X-Webhook-Token') || ''));
  const secret = Buffer.from(BOTORDER_SECRET);
  return secret.length >= 16 && token.length === secret.length && crypto.timingSafeEqual(token, secret);
}
const tgEsc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function daySummaryText(store, day) {
  const prev = moscowDayList(2, day)[0];
  const dayOrders = d => store.orders.filter(o => moscowDay(o.createdAt) === d);
  const live = list => list.filter(o => o.status !== 'cancelled');
  const cur = live(dayOrders(day)), before = live(dayOrders(prev));
  const v = visits.days[day] || {}, vPrev = visits.days[prev] || {};
  const revenue = cur.reduce((s, o) => s + o.total, 0), revenuePrev = before.reduce((s, o) => s + o.total, 0);
  const rubs = n => n.toLocaleString('ru-RU') + ' ₽';
  const delta = (a, b) => !b ? '' : ` (${a >= b ? '+' : '−'}${Math.round(Math.abs(a - b) / b * 100)}%)`;
  const [y, m, d] = day.split('-');
  const lines = [`📊 <b>Two Boots за ${d}.${m}.${y}</b>`, '',
    `👥 Посетители: <b>${v.visitors || 0}</b>${delta(v.visitors || 0, vPrev.visitors || 0)}`,
    `🛒 Заказы: <b>${cur.length}</b>${delta(cur.length, before.length)}${cur.length ? ` · конверсия ${((cur.length / (v.visitors || 1)) * 100).toFixed(1).replace('.', ',')}%` : ''}`,
    `💰 Выручка: <b>${rubs(revenue)}</b>${delta(revenue, revenuePrev)}${cur.length ? ` · средний чек ${rubs(Math.round(revenue / cur.length))}` : ''}`];
  const cancelled = dayOrders(day).length - cur.length;
  if (cancelled) lines.push(`❌ Отменено: ${cancelled}`);
  const paid = cur.filter(o => o.paidAt);
  if (paid.length) lines.push(`💳 Оплачено онлайн: ${paid.length} на ${rubs(paid.reduce((s, o) => s + o.total, 0))}`);
  const spend = (store.adSpend || []).filter(e => e.date === day).reduce((s, e) => s + e.amount, 0);
  if (spend) lines.push(`📣 Реклама: ${rubs(spend)}${revenue ? ` · ДРР ${Math.round(spend / revenue * 100)}%` : ''}`);
  const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
  const products = {};
  cur.forEach(o => o.items.forEach(it => { products[it.name] = (products[it.name] || 0) + it.qty; }));
  if (cur.length) lines.push('', '<b>Продано:</b>', ...top(products, 5).map(([name, q]) => `• ${tgEsc(name)} — ${q} шт.`));
  const sources = top(v.sources || {}, 4);
  if (sources.length) {
    const ordersBy = {};
    cur.forEach(o => { if (o.source) ordersBy[o.source] = (ordersBy[o.source] || 0) + 1; });
    lines.push('', '<b>Откуда пришли:</b>', ...sources.map(([k, n]) => `• ${tgEsc(trafficSourceLabel(k))} — ${n}${ordersBy[k] ? `, заказов: ${ordersBy[k]}` : ''}`));
  }
  const regions = top(v.regions || {}, 4);
  if (regions.length) lines.push('', '<b>Регионы:</b>', ...regions.map(([k, n]) => `• ${tgEsc(geoRegionLabel(k))} — ${n}`));
  const f = v.funnel || {};
  if (f.product || f.cart) lines.push('', `<b>Воронка:</b> ${v.visitors || 0} → товар ${f.product || 0} → корзина ${f.cart || 0} → оформление ${f.checkout || 0} → заказ ${cur.length}`);
  return lines.join('\n');
}
app.get('/api/bot/summary', (req, res) => {
  if (!botAuthorized(req)) return res.status(403).json({ error: 'forbidden' });
  const today = moscowDay(new Date().toISOString());
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || '')) ? req.query.day : moscowDayList(2, today)[0];
  res.json({ day, text: daySummaryText(readStore(), day) });
});

/* ===== Admin: articles ===== */
function parseArticleBody(body) {
  return {
    title: String(body.title || '').trim().slice(0, 150),
    slug: slugify(String(body.slug || '').trim() || String(body.title || '')).slice(0, 80),
    description: String(body.description || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    body: String(body.body || '').slice(0, 50000),
    published: body.published === 'true' || body.published === true,
  };
}

app.get('/api/admin/articles', requireAdmin, (req, res) => {
  const articles = [...readStore().articles].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ articles });
});

app.post('/api/admin/articles/preview', requireAdmin, (req, res) => {
  res.json({ html: renderArticleBody((req.body || {}).body) });
});

app.post('/api/admin/articles', requireAdmin, upload.single('cover'), async (req, res) => {
  const cover = req.file ? '/uploads/' + await optimizeImage(req.file.filename) : null;
  const data = parseArticleBody(req.body || {});
  const store = readStore();
  if (!data.title || !data.body.trim()) { removeUpload(cover); return res.status(400).json({ error: 'Нужны заголовок и текст статьи' }); }
  if (store.articles.some(a => a.slug === data.slug)) { removeUpload(cover); return res.status(400).json({ error: 'Статья с таким адресом уже есть — поменяйте заголовок или адрес' }); }
  const now = new Date().toISOString();
  const article = { id: crypto.randomUUID(), ...data, cover, createdAt: now, updatedAt: now, ...(data.published ? { publishedAt: now } : {}) };
  store.articles.push(article);
  writeStore(store);
  res.json(article);
});

app.put('/api/admin/articles/:id', requireAdmin, upload.single('cover'), async (req, res) => {
  const cover = req.file ? '/uploads/' + await optimizeImage(req.file.filename) : null;
  const data = parseArticleBody(req.body || {});
  const store = readStore();
  const article = store.articles.find(a => a.id === req.params.id);
  if (!article) { removeUpload(cover); return res.status(404).json({ error: 'Статья не найдена' }); }
  if (!data.title || !data.body.trim()) { removeUpload(cover); return res.status(400).json({ error: 'Нужны заголовок и текст статьи' }); }
  if (store.articles.some(a => a.slug === data.slug && a.id !== article.id)) { removeUpload(cover); return res.status(400).json({ error: 'Статья с таким адресом уже есть' }); }
  if (data.published && !article.published) article.publishedAt = new Date().toISOString();
  if (cover) { removeUpload(article.cover); article.cover = cover; }
  if (req.body.removeCover === 'true' && !cover) { removeUpload(article.cover); article.cover = null; }
  Object.assign(article, data, { updatedAt: new Date().toISOString() });
  writeStore(store);
  res.json(article);
});

app.delete('/api/admin/articles/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const idx = store.articles.findIndex(a => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Статья не найдена' });
  const [removed] = store.articles.splice(idx, 1);
  removeUpload(removed.cover);
  writeStore(store);
  res.json({ ok: true });
});

/* ===== Admin: reviews ===== */
app.get('/api/admin/reviews', requireAdmin, (req, res) => {
  const { reviews, products } = readStore();
  const names = Object.fromEntries(products.map(p => [p.id, p.name]));
  res.json({
    reviews: [...reviews]
      // awaiting moderation first, then newest first
      .sort((a, b) => (b.status === 'pending') - (a.status === 'pending') || new Date(b.createdAt) - new Date(a.createdAt))
      .map(r => ({ ...r, productName: names[r.productId] || r.productId })),
  });
});

app.patch('/api/admin/reviews/:id', requireAdmin, (req, res) => {
  // status: publish / hide; reply: the shop's answer shown under the review ('' removes it)
  const { status, reply } = req.body || {};
  if (status === undefined && reply === undefined) return res.status(400).json({ error: 'Нечего менять' });
  if (status !== undefined && !['approved', 'hidden', 'pending'].includes(status)) return res.status(400).json({ error: 'Некорректный статус' });
  const store = readStore();
  const review = store.reviews.find(r => r.id === req.params.id);
  if (!review) return res.status(404).json({ error: 'Отзыв не найден' });
  if (status !== undefined) review.status = status;
  if (reply !== undefined) {
    const text = String(reply || '').trim().slice(0, 2000);
    if (text) review.reply = { text, at: new Date().toISOString(), by: req.session.username || 'admin' };
    else delete review.reply;
  }
  writeStore(store);
  scheduleIndexNow();
  res.json({ ok: true, reply: review.reply || null });
});

app.delete('/api/admin/reviews/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const idx = store.reviews.findIndex(r => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Отзыв не найден' });
  store.reviews.splice(idx, 1);
  writeStore(store);
  res.json({ ok: true });
});

/* ===== Admin: promo codes ===== */
app.get('/api/admin/promos', requireAdmin, (req, res) => {
  res.json({ promos: readStore().promos });
});

app.post('/api/admin/promos', requireAdmin, (req, res) => {
  const body = req.body || {};
  const code = normPromoCode(body.code);
  if (!/^[A-Z0-9_-]{3,30}$/.test(code)) {
    return res.status(400).json({ error: 'Код — от 3 до 30 символов: латинские буквы, цифры, «-» или «_»' });
  }
  if (!PROMO_TYPES.includes(body.type)) return res.status(400).json({ error: 'Выберите тип скидки' });
  const value = Math.round(Number(body.value));
  if (!(value > 0) || (body.type === 'percent' && value > 90)) {
    return res.status(400).json({ error: body.type === 'percent' ? 'Скидка — от 1 до 90%' : 'Укажите сумму скидки в рублях' });
  }
  const expiresAt = body.expiresAt ? String(body.expiresAt) : null;
  if (expiresAt && !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) return res.status(400).json({ error: 'Некорректная дата окончания' });
  const store = readStore();
  if (store.promos.some(p => p.code === code)) return res.status(400).json({ error: 'Такой промокод уже есть' });
  const partner = String(body.partner || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  store.promos.push({
    code, type: body.type, value,
    minTotal: Math.max(0, Math.round(Number(body.minTotal) || 0)),
    expiresAt,
    maxUses: Math.max(0, Math.round(Number(body.maxUses) || 0)),
    uses: 0,
    active: true,
    // a coach or partner who hands out this code, and their share of what it brings in
    ...(partner ? { partner, commission: Math.max(0, Math.min(50, Number(body.commission) || 0)), paidOut: 0 } : {}),
    createdAt: new Date().toISOString(),
  });
  writeStore(store);
  res.json({ promos: store.promos });
});

app.patch('/api/admin/promos/:code', requireAdmin, (req, res) => {
  const store = readStore();
  const promo = store.promos.find(p => p.code === req.params.code);
  if (!promo) return res.status(404).json({ error: 'Промокод не найден' });
  const body = req.body || {};
  if (typeof body.active === 'boolean') promo.active = body.active;
  if (body.partner !== undefined) {
    const partner = String(body.partner || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (partner) { promo.partner = partner; promo.paidOut = promo.paidOut || 0; } else { delete promo.partner; delete promo.commission; }
  }
  if (body.commission !== undefined && promo.partner) promo.commission = Math.max(0, Math.min(50, Number(body.commission) || 0));
  // a payout to the partner is recorded as an amount added to what they have been paid
  if (body.payout !== undefined && promo.partner) {
    const amount = Math.round(Number(body.payout));
    if (!amount) return res.status(400).json({ error: 'Укажите сумму выплаты' });
    promo.paidOut = Math.max(0, (promo.paidOut || 0) + amount);
    (promo.payouts = promo.payouts || []).push({ amount, at: new Date().toISOString() });
  }
  writeStore(store);
  res.json({ promos: store.promos });
});

// What each partner's code brought: orders and sales (goods after discount, without delivery),
// commission on completed orders («заработано») and on orders still in progress («ожидается»).
app.get('/api/admin/partners', requireAdmin, (req, res) => {
  const store = readStore();
  const monthStart = moscowDay(new Date().toISOString()).slice(0, 8) + '01';
  const partners = store.promos.filter(p => p.partner).map(p => {
    const orders = store.orders.filter(o => o.promo && o.promo.code === p.code && o.status !== 'cancelled');
    const goods = o => (o.subtotal != null ? o.subtotal : o.total) - (o.promo ? o.promo.discount : 0);
    const sum = list => list.reduce((s, o) => s + goods(o), 0);
    const pct = (p.commission || 0) / 100;
    const done = orders.filter(o => o.status === 'completed');
    const earned = Math.round(sum(done) * pct);
    return {
      code: p.code, partner: p.partner, commission: p.commission || 0, active: p.active,
      orders: orders.length, sales: sum(orders),
      monthOrders: orders.filter(o => moscowDay(o.createdAt) >= monthStart).length,
      earned, pending: Math.round(sum(orders.filter(o => o.status !== 'completed')) * pct),
      paidOut: p.paidOut || 0, toPay: Math.max(0, earned - (p.paidOut || 0)),
    };
  });
  res.json({ partners });
});

app.delete('/api/admin/promos/:code', requireAdmin, (req, res) => {
  const store = readStore();
  const idx = store.promos.findIndex(p => p.code === req.params.code);
  if (idx === -1) return res.status(404).json({ error: 'Промокод не найден' });
  store.promos.splice(idx, 1);
  writeStore(store);
  res.json({ promos: store.promos });
});

app.get('/api/admin/backup', requireSuperAdmin, (req, res) => {
  const date = new Date().toISOString().slice(0, 10);
  res.attachment(`two-boots-backup-${date}.zip`);
  const archive = archiver('zip');
  archive.on('error', err => { console.error('Не удалось собрать резервную копию:', err.message); res.destroy(err); });
  archive.pipe(res);
  // Read synchronously so a concurrent writeStore can't leave a half-written store.json in the zip.
  archive.append(fs.readFileSync(DATA_FILE), { name: 'store.json' });
  archive.directory(UPLOADS_DIR, 'uploads');
  archive.finalize();
});

/* ===== Daily automatic backups ===== */
// Every night (after 03:00 Moscow time) store.json is zipped into DATA_DIR/backups — the last
// BACKUP_KEEP_DAYS are kept, so a mistake in the admin can be rolled back — and emailed to
// BACKUP_EMAIL, so a copy survives even if the Railway volume is lost. Photos are not included
// (they can be large for email); the manual «Резервная копия» button still has them.
const BACKUP_KEEP_DAYS = 14;
const BACKUP_EMAIL = process.env.BACKUP_EMAIL === 'off' ? '' : (process.env.BACKUP_EMAIL || OWNER_EMAIL);
const BACKUP_NAME_RE = /^store-\d{4}-\d{2}-\d{2}\.zip$/;
const moscowNow = () => new Date(Date.now() + 3 * 60 * 60 * 1000); // UTC+3, no DST

function zipStoreJson() {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip');
    const chunks = [];
    archive.on('data', c => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    archive.append(fs.readFileSync(DATA_FILE), { name: 'store.json' });
    archive.finalize();
  });
}

function listBackups() {
  return fs.readdirSync(BACKUPS_DIR).filter(f => BACKUP_NAME_RE.test(f)).sort().reverse();
}

let backupRunning = false;
async function runDailyBackup() {
  const now = moscowNow();
  if (backupRunning || now.getUTCHours() < 3) return;
  const day = now.toISOString().slice(0, 10);
  const name = `store-${day}.zip`;
  const file = path.join(BACKUPS_DIR, name);
  if (fs.existsSync(file)) return;
  backupRunning = true;
  try {
    const zip = await zipStoreJson();
    fs.writeFileSync(file, zip);
    listBackups().slice(BACKUP_KEEP_DAYS).forEach(old => fs.unlinkSync(path.join(BACKUPS_DIR, old)));
    console.log(`Резервная копия сохранена: ${name}`);
    if (mailTransport && BACKUP_EMAIL) {
      const s = readStore();
      await mailTransport.sendMail({
        from: MAIL_FROM,
        to: BACKUP_EMAIL,
        subject: `Резервная копия Two Boots за ${day.split('-').reverse().join('.')}`,
        text: `Автоматическая резервная копия базы сайта (без фото).\n\nТоваров: ${s.products.length}, заказов: ${s.orders.length}, клиентов: ${s.users.length}, промокодов: ${(s.promos || []).length}.\n\nВнутри store.json — каталог, заказы, клиенты (с хешами паролей), администраторы и промокоды. Храните письмо в надёжном месте. Чтобы восстановить, положите store.json в DATA_DIR на сервере и перезапустите сервис.`,
        attachments: [{ filename: `two-boots-${name}`, content: zip }],
      });
    }
  } catch (err) {
    console.error('Не удалось сделать автоматическую резервную копию:', err.message);
  } finally {
    backupRunning = false;
  }
}
setInterval(runDailyBackup, 30 * 60 * 1000);

/* ===== Abandoned cart reminder =====
   One email, 3 hours after a signed-in customer last changed a cart they didn't order —
   only to those who ticked «напоминания и новости», never twice for the same cart. */
const CART_REMIND_AFTER_MS = 3 * 3600 * 1000;
const CART_REMIND_UNTIL_MS = 7 * 24 * 3600 * 1000;
function sendCartReminders(now = Date.now()) {
  const store = readStore();
  let sent = 0;
  for (const user of store.users) {
    const c = user.cart;
    if (!c || !c.items.length || c.remindedAt || !user.marketingConsentAt || user.noEmails) continue;
    const age = now - new Date(c.updatedAt).getTime();
    if (age < CART_REMIND_AFTER_MS || age > CART_REMIND_UNTIL_MS) continue;
    if (store.orders.some(o => o.userId === user.id && o.createdAt > c.updatedAt)) continue;
    const lines = c.items.map(l => {
      const p = store.products.find(x => x.id === l.id && !x.hidden && canOrder(x));
      return p && `${p.name}${l.size ? ' (' + l.size + ')' : ''} — ${l.qty} шт.`;
    }).filter(Boolean);
    c.remindedAt = new Date(now).toISOString();
    if (!lines.length) continue;
    sent++;
    if (mailTransport) mailTransport.sendMail({
      from: MAIL_FROM,
      to: user.email,
      subject: 'Вы оставили товары в корзине — Two Boots',
      text: `Здравствуйте${user.name ? ', ' + user.name : ''}!\n\nВ вашей корзине остались товары:\n${lines.join('\n')}\n\nОформить заказ: ${SITE_ORIGIN}/?cart=1\n\nЕсли есть вопросы по размеру или доставке — просто ответьте на это письмо или позвоните: +7 926 349-75-86.\n\nНе хотите получать напоминания? Отписаться: ${unsubscribeUrl(user)}`,
    }).catch(err => console.error('Не удалось отправить напоминание о корзине:', err.message));
  }
  writeStore(store);
  return sent;
}

/* ===== Review request =====
   One email per order: 2 days after it was marked completed, or 10 days after it was shipped
   if nobody marked it completed — with links straight to each product's reviews. Not for
   one-click orders (no email) and not for customers who unsubscribed. */
const DAY_MS = 24 * 3600 * 1000;
function sendReviewRequests(now = Date.now()) {
  const store = readStore();
  let sent = 0;
  for (const order of store.orders) {
    if (order.reviewRequestedAt || order.status === 'cancelled' || !order.userId) continue;
    const due = (order.completedAt && now - new Date(order.completedAt).getTime() >= 2 * DAY_MS)
      || (order.status === 'shipped' && order.shippedAt && now - new Date(order.shippedAt).getTime() >= 10 * DAY_MS);
    if (!due) continue;
    order.reviewRequestedAt = new Date(now).toISOString();
    const user = store.users.find(u => u.id === order.userId);
    if (!user || user.noEmails) continue;
    const products = [...new Map(order.items.map(it => [it.id, store.products.find(p => p.id === it.id && !p.hidden)])).values()].filter(Boolean);
    if (!products.length) continue;
    sent++;
    if (mailTransport) mailTransport.sendMail({
      from: MAIL_FROM,
      to: user.email,
      replyTo: OWNER_EMAIL,
      subject: `Как вам покупка? Заказ №${order.number} — Two Boots`,
      text: `Здравствуйте${user.name ? ', ' + user.name : ''}!\n\nНадеемся, заказ №${order.number} уже радует на льду. Расскажите, как вам покупка — пара слов и оценка очень помогут другим фигуристам с выбором:\n\n${products.map(p => `${p.name}: ${SITE_ORIGIN}/product/${p.id}#reviews`).join('\n')}\n\nЕсли что-то не так — просто ответьте на это письмо, разберёмся.\n\nНе хотите получать такие письма? Отписаться: ${unsubscribeUrl(user)}`,
    }).catch(err => console.error('Не удалось отправить просьбу об отзыве:', err.message));
  }
  writeStore(store);
  return sent;
}
setInterval(() => {
  try { sendCartReminders(); } catch (e) { console.error('Напоминания о корзине:', e.message); }
  try { sendReviewRequests(); } catch (e) { console.error('Просьбы об отзыве:', e.message); }
}, 15 * 60 * 1000).unref();
// Lets the smoke tests run the reminder job at a chosen moment instead of waiting hours.
if (process.env.NODE_ENV === 'test') {
  app.post('/api/test/run-reminders', (req, res) => {
    const at = Date.now() + Number((req.body || {}).shiftMs || 0);
    res.json({ cart: sendCartReminders(at), reviews: sendReviewRequests(at) });
  });
}
setTimeout(runDailyBackup, 60 * 1000);

app.get('/api/admin/backups', requireSuperAdmin, (req, res) => {
  res.json({
    backups: listBackups().map(name => ({ name, size: fs.statSync(path.join(BACKUPS_DIR, name)).size })),
    email: BACKUP_EMAIL && mailTransport ? BACKUP_EMAIL : null,
  });
});

/* ===== Restore from a backup (moving servers, undoing a mistake) ===== */
// Accepts the zip from «Резервная копия» (store.json + uploads/) or a nightly store-*.zip.
// Only store.json and flat uploads/<file> entries are used — nothing can be written outside
// DATA_DIR. The current store is kept as store.before-restore-<time>.json.
const restoreUpload = multer({ dest: os.tmpdir(), limits: { fileSize: 500 * 1024 * 1024 } });
app.post('/api/admin/restore', requireSuperAdmin, restoreUpload.single('backup'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Выберите файл резервной копии (.zip)' });
  try {
    let zip;
    try { zip = new AdmZip(req.file.path); } catch (e) { return res.status(400).json({ error: 'Это не zip-архив резервной копии' }); }
    const entries = zip.getEntries();
    const storeEntry = entries.find(e => e.entryName === 'store.json');
    if (!storeEntry) return res.status(400).json({ error: 'В архиве нет store.json — это не резервная копия сайта' });
    let restored;
    try { restored = JSON.parse(storeEntry.getData().toString('utf8')); } catch (e) { return res.status(400).json({ error: 'store.json в архиве повреждён' }); }
    if (!restored || !Array.isArray(restored.products) || typeof restored.categories !== 'object' || !Array.isArray(restored.admins) || !restored.admins.length) {
      return res.status(400).json({ error: 'store.json в архиве не похож на базу сайта' });
    }
    const photos = entries.filter(e => !e.isDirectory && /^uploads\/[A-Za-z0-9._-]+$/.test(e.entryName) && !e.entryName.includes('..'));
    fs.copyFileSync(DATA_FILE, path.join(DATA_DIR, `store.before-restore-${Date.now()}.json`));
    photos.forEach(e => fs.writeFileSync(path.join(UPLOADS_DIR, path.basename(e.entryName)), e.getData()));
    normalizeStore(restored);
    writeStore(restored);
    console.log(`Восстановлено из копии: товаров ${restored.products.length}, заказов ${restored.orders.length}, фото ${photos.length}`);
    res.json({ ok: true, products: restored.products.length, orders: restored.orders.length, users: restored.users.length, photos: photos.length });
  } finally {
    fs.rm(req.file.path, { force: true }, () => {});
  }
});

app.get('/api/admin/backups/:name', requireSuperAdmin, (req, res) => {
  if (!BACKUP_NAME_RE.test(req.params.name)) return res.status(400).json({ error: 'Некорректное имя файла' });
  const file = path.join(BACKUPS_DIR, req.params.name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Копия не найдена' });
  res.download(file, `two-boots-${req.params.name}`);
});

/* ===== Admin: categories ===== */
app.post('/api/admin/categories', requireAdmin, (req, res) => {
  const { id, label } = req.body || {};
  if (!id || !label) return res.status(400).json({ error: 'id и label обязательны' });
  const slug = slugify(id);
  const store = readStore();
  if (store.categories[slug]) return res.status(400).json({ error: 'Категория с таким id уже существует' });
  store.categories[slug] = label;
  writeStore(store);
  res.json({ categories: store.categories, products: store.products });
});
app.put('/api/admin/categories/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const { id } = req.params;
  const { label } = req.body || {};
  if (!store.categories[id]) return res.status(404).json({ error: 'Категория не найдена' });
  store.categories[id] = label;
  writeStore(store);
  res.json({ categories: store.categories, products: store.products });
});
app.delete('/api/admin/categories/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const { id } = req.params;
  if (!store.categories[id]) return res.status(404).json({ error: 'Категория не найдена' });
  const inUse = store.products.some(p => p.cat === id);
  if (inUse) return res.status(400).json({ error: 'В категории ещё есть товары — сначала удалите или перенесите их' });
  delete store.categories[id];
  writeStore(store);
  res.json({ categories: store.categories, products: store.products });
});

/* ===== Admin: products ===== */
// Size options the buyer picks from ("S, M, L" in the admin form). Separate from `size`, which
// marks a colour/size variant that is its own product (the suitcases).
function parseSizes(raw) {
  const list = String(raw || '').split(/[,;\n]/).map(x => x.trim().slice(0, 30)).filter(Boolean);
  return [...new Set(list)].slice(0, 20);
}

// "С этим покупают": ids picked in the admin (JSON array); unknown ids are dropped on save.
function parseRelated(raw) {
  let ids = [];
  try { ids = JSON.parse(raw || '[]'); } catch (e) { ids = []; }
  ids = Array.isArray(ids) ? [...new Set(ids.filter(x => typeof x === 'string'))].slice(0, 8) : [];
  return ids.length ? ids : undefined;
}

function parseProductBody(body) {
  let specs = [];
  if (body.specs) {
    try { specs = JSON.parse(body.specs); } catch (e) { specs = []; }
  }
  const discountPercent = Math.min(95, Math.max(0, Number(body.discountPercent) || 0));
  return {
    cat: body.cat,
    name: body.name,
    price: Number(body.price) || 0,
    desc: body.desc || '',
    color: body.color || undefined,
    size: body.size || undefined,
    specs,
    discountPercent: discountPercent || undefined,
    stock: normStock(body.stock),
    quantity: normQuantity(body.quantity),
    // products with the same group are one model in different colours (swatches on the product page)
    group: String(body.group || '').trim() ? slugify(String(body.group).trim()).slice(0, 60) || undefined : undefined,
    colorHex: /^#[0-9a-f]{6}$/i.test(String(body.colorHex || '').trim()) ? String(body.colorHex).trim().toLowerCase() : undefined,
    sizes: parseSizes(body.sizes).length ? parseSizes(body.sizes) : undefined,
    related: parseRelated(body.related),
    hidden: body.hidden === 'true' || body.hidden === true || undefined,
    preorder: body.preorder === 'true' || body.preorder === true || undefined,
    preorderNote: String(body.preorderNote || '').trim().slice(0, 160) || undefined,
  };
}

/* ===== Photo optimisation ===== */
// Phone photos arrive at 3–8 MB and 4000px; the site never shows them larger than ~600px.
// Every upload becomes a JPEG no bigger than IMAGE_MAX_SIDE, EXIF-rotated, transparency on white.
const IMAGE_MAX_SIDE = 1200;
const IMAGE_OK_BYTES = 400 * 1024;

// Returns the filename to store: the optimised JPEG, or the original if it can't be processed
// (unsupported format, sharp missing) or if re-encoding a JPEG wouldn't make it smaller.
async function optimizeImage(filename) {
  if (!sharp) return filename;
  const src = path.join(UPLOADS_DIR, filename);
  const outName = path.basename(filename, path.extname(filename)) + '.jpg';
  const tmp = path.join(UPLOADS_DIR, outName + '.tmp');
  try {
    await sharp(src)
      .rotate()
      .resize(IMAGE_MAX_SIDE, IMAGE_MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82, mozjpeg: true })
      .toFile(tmp);
    if (outName === filename && fs.statSync(tmp).size >= fs.statSync(src).size) {
      fs.unlinkSync(tmp);
      return filename;
    }
    fs.renameSync(tmp, path.join(UPLOADS_DIR, outName));
    if (outName !== filename) fs.unlinkSync(src);
    return outName;
  } catch (err) {
    console.error(`Не удалось сжать фото ${filename}:`, err.message);
    fs.rmSync(tmp, { force: true });
    return filename;
  }
}

// One-off pass over photos uploaded before optimisation existed. Each product is re-read and
// written right after its own conversion, so concurrent admin edits aren't overwritten.
async function optimizeExistingUploads() {
  const marker = path.join(DATA_DIR, '.uploads-optimized-v1');
  if (!sharp || fs.existsSync(marker)) return;
  let saved = 0, count = 0;
  for (const p of readStore().products) {
    if (!p.img || !p.img.startsWith('/uploads/')) continue;
    const name = path.basename(p.img);
    const file = path.join(UPLOADS_DIR, name);
    if (!fs.existsSync(file)) continue;
    const before = fs.statSync(file).size;
    let big = before > IMAGE_OK_BYTES || !/\.jpe?g$/i.test(name);
    if (!big) {
      try {
        const { width, height } = await sharp(file).metadata();
        big = width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE;
      } catch (e) { continue; }
    }
    if (!big) continue;
    const newName = await optimizeImage(name);
    if (newName === name && fs.statSync(file).size === before) continue;
    const store = readStore();
    store.products.forEach(x => { if (x.img === p.img) x.img = '/uploads/' + newName; });
    writeStore(store);
    count++;
    saved += before - fs.statSync(path.join(UPLOADS_DIR, newName)).size;
  }
  fs.writeFileSync(marker, new Date().toISOString());
  if (count) console.log(`Сжато ранее загруженных фото: ${count}, освобождено ${Math.round(saved / 1024 / 1024 * 10) / 10} МБ`);
}
setTimeout(() => optimizeExistingUploads().catch(err => console.error('Сжатие старых фото:', err.message)), 5000);

// Main photo (`image`, stored as `img`) plus up to MAX_EXTRA_IMAGES gallery photos (`images`).
const MAX_EXTRA_IMAGES = 10;
const productUpload = upload.fields([{ name: 'image', maxCount: 1 }, { name: 'images', maxCount: MAX_EXTRA_IMAGES }]);

function removeUpload(url) {
  if (url && url.startsWith('/uploads/')) fs.unlink(path.join(UPLOADS_DIR, path.basename(url)), () => {});
}
// Optimise every uploaded file before the store is read: nothing awaits after that point,
// so a concurrent admin write can't be lost.
async function optimizeProductUploads(req) {
  const files = req.files || {};
  const main = files.image && files.image[0] ? '/uploads/' + await optimizeImage(files.image[0].filename) : null;
  const extras = [];
  for (const f of files.images || []) extras.push('/uploads/' + await optimizeImage(f.filename));
  return { main, extras, discard: () => [main, ...extras].forEach(removeUpload) };
}

app.post('/api/admin/products', requireAdmin, productUpload, async (req, res) => {
  const uploads = await optimizeProductUploads(req);
  const store = readStore();
  const data = parseProductBody(req.body);
  const invalid = !data.cat || !store.categories[data.cat] ? 'Укажите существующую категорию'
    : !data.name ? 'Название обязательно' : Number.isNaN(data.quantity) ? 'Остаток — целое число от 0' : null;
  if (invalid) { uploads.discard(); return res.status(400).json({ error: invalid }); }

  let id = slugify(data.name);
  if (store.products.some(p => p.id === id)) id = id + '-' + Date.now().toString(36);
  if (data.related) data.related = data.related.filter(r => store.products.some(p => p.id === r));
  if (data.related && !data.related.length) delete data.related;

  const product = { id, ...data };
  if (!product.color) delete product.color;
  if (!product.size) delete product.size;
  if (product.quantity === undefined) delete product.quantity;
  if (!product.group) delete product.group;
  if (!product.colorHex) delete product.colorHex;
  syncStockWithQuantity(product);
  if (uploads.main) product.img = uploads.main;
  if (uploads.extras.length) product.images = uploads.extras;

  store.products.push(product);
  linkColorModels(store);
  writeStore(store);
  res.json(product);
});

app.put('/api/admin/products/:id', requireAdmin, productUpload, async (req, res) => {
  const uploads = await optimizeProductUploads(req);
  const store = readStore();
  const idx = store.products.findIndex(p => p.id === req.params.id);
  if (idx === -1) { uploads.discard(); return res.status(404).json({ error: 'Товар не найден' }); }
  const data = parseProductBody(req.body);
  if (!data.cat || !store.categories[data.cat]) { uploads.discard(); return res.status(400).json({ error: 'Укажите существующую категорию' }); }
  if (Number.isNaN(data.quantity)) { uploads.discard(); return res.status(400).json({ error: 'Остаток — целое число от 0' }); }

  const existing = store.products[idx];
  if (data.related) data.related = data.related.filter(r => r !== existing.id && store.products.some(p => p.id === r));
  if (data.related && !data.related.length) data.related = undefined;
  // A form without the Model / swatch fields (an admin tab opened before they existed) keeps them.
  if (req.body.group === undefined) data.group = existing.group;
  if (req.body.colorHex === undefined) data.colorHex = existing.colorHex;
  if (req.body.preorder === undefined) { data.preorder = existing.preorder; data.preorderNote = existing.preorderNote; }
  const updated = { ...existing, ...data };
  if (!data.color) delete updated.color;
  if (!data.size) delete updated.size;
  if (!updated.group) delete updated.group;
  if (!updated.colorHex) delete updated.colorHex;
  if (req.body.group !== undefined) {
    if (!data.group && existing.group) updated.groupOff = true; // cleared on purpose: don't re-link
    else if (data.group) delete updated.groupOff;
  }
  if (data.quantity === undefined) { delete updated.quantity; delete updated.lowStockAlerted; }
  syncStockWithQuantity(updated);

  if (uploads.main) {
    removeUpload(existing.img);
    updated.img = uploads.main;
  }

  // keepImages lists the gallery photos the admin left in place (absent = keep all).
  const before = existing.images || [];
  let kept = before;
  if (req.body.keepImages !== undefined) {
    let wanted = [];
    try { wanted = JSON.parse(req.body.keepImages); } catch (e) { wanted = before; }
    kept = before.filter(u => Array.isArray(wanted) && wanted.includes(u));
  }
  before.filter(u => !kept.includes(u)).forEach(removeUpload);
  const gallery = [...kept, ...uploads.extras];
  gallery.slice(MAX_EXTRA_IMAGES).forEach(removeUpload);
  if (gallery.length) updated.images = gallery.slice(0, MAX_EXTRA_IMAGES);
  else delete updated.images;

  // A fresh copy gets its address from the name it was given (nothing links to it yet).
  if (updated.draftCopy) {
    delete updated.draftCopy;
    if (updated.name !== existing.name) {
      let newId = slugify(updated.name);
      if (store.products.some((p, i) => i !== idx && p.id === newId)) newId += '-' + Date.now().toString(36);
      store.products.forEach(p => { if (p.related) p.related = p.related.map(r => (r === existing.id ? newId : r)); });
      updated.id = newId;
    }
  }
  store.products[idx] = updated;
  linkColorModels(store);
  // «the same price for every colour»: the other colours of this model in the same size/variant
  if (req.body.priceToModel === 'true' && updated.group) {
    sameModelVariant(store, updated).forEach(p => { p.price = updated.price; });
  }
  const restockDue = takeRestockSubs(store, [[existing, updated]]);
  writeStore(store);
  sendRestockEmails(restockDue);
  res.json(updated);
});

// A copy of a product — for variants that differ only in colour. It is hidden until the
// admin changes what differs and shows it; photos are copied to new files, so deleting
// either product never removes the other's pictures. Stock isn't copied.
app.post('/api/admin/products/:id/duplicate', requireAdmin, (req, res) => {
  const store = readStore();
  const idx = store.products.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Товар не найден' });
  const src = store.products[idx];
  const copyPhoto = url => {
    if (!url || !url.startsWith('/uploads/')) return url; // built-in pictures are shared files that are never deleted
    const fresh = crypto.randomBytes(16).toString('hex') + path.extname(url);
    try { fs.copyFileSync(path.join(UPLOADS_DIR, path.basename(url)), path.join(UPLOADS_DIR, fresh)); return '/uploads/' + fresh; }
    catch (e) { return undefined; }
  };
  const { id, quantity, lowStockAlerted, hidden, img, images, ...rest } = src;
  const name = `${src.name} (копия)`;
  let newId = slugify(name);
  if (store.products.some(p => p.id === newId)) newId += '-' + Date.now().toString(36);
  // draftCopy: the address (/product/<id>) is rebuilt from the real name on the first save
  const copy = { ...JSON.parse(JSON.stringify(rest)), id: newId, name, hidden: true, draftCopy: true };
  if (quantity !== undefined) delete copy.stock; // the source's «sold out» came from its own count
  // a copy is another colour of the same model
  if (!src.group || src.group === slugify(src.name)) src.group = slugify(modelBaseName(src)) || src.id;
  copy.group = src.group;
  delete src.groupOff; delete copy.groupOff;
  delete copy.colorHex;
  const mainPhoto = copyPhoto(img);
  if (mainPhoto) copy.img = mainPhoto;
  const gallery = (images || []).map(copyPhoto).filter(Boolean);
  if (gallery.length) copy.images = gallery;
  store.products.splice(idx + 1, 0, copy); // right after the original in the list
  writeStore(store);
  res.json(copy);
});

app.patch('/api/admin/products/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const idx = store.products.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Товар не найден' });
  const { hidden, discountPercent, stock, quantity } = req.body || {};
  const before = { ...store.products[idx] };
  if (quantity !== undefined) {
    const q = normQuantity(quantity);
    if (Number.isNaN(q)) return res.status(400).json({ error: 'Остаток — целое число от 0' });
    if (q === undefined) { delete store.products[idx].quantity; delete store.products[idx].lowStockAlerted; } else store.products[idx].quantity = q;
  }
  if (hidden !== undefined) {
    if (hidden) store.products[idx].hidden = true;
    else delete store.products[idx].hidden;
  }
  if (stock !== undefined) {
    if (normStock(stock)) store.products[idx].stock = normStock(stock);
    else delete store.products[idx].stock;
  }
  if (discountPercent !== undefined) {
    const pct = Math.min(95, Math.max(0, Number(discountPercent) || 0));
    if (pct > 0) store.products[idx].discountPercent = pct;
    else delete store.products[idx].discountPercent;
  }
  syncStockWithQuantity(store.products[idx]);
  const restockDue = takeRestockSubs(store, [[before, store.products[idx]]]);
  writeStore(store);
  sendRestockEmails(restockDue);
  res.json(store.products[idx]);
});

app.post('/api/admin/products/bulk', requireAdmin, (req, res) => {
  const { ids, hidden, discountPercent, stock, price } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'Не выбраны товары' });
  // price: { mode: 'set' | 'percent' | 'add', value, round: 0 | 1 | 10 | 50 | 100 }
  let newPrice = null;
  if (price !== undefined) {
    const value = Number(String((price || {}).value).replace(',', '.').replace(/\s/g, ''));
    const mode = (price || {}).mode;
    const round = [1, 10, 50, 100].includes(Number(price.round)) ? Number(price.round) : 1;
    if (!['set', 'percent', 'add'].includes(mode) || !Number.isFinite(value)) return res.status(400).json({ error: 'Укажите, как изменить цену' });
    if (mode === 'set' && value <= 0) return res.status(400).json({ error: 'Цена должна быть больше 0' });
    if (mode === 'percent' && (value <= -95 || value > 1000)) return res.status(400).json({ error: 'Изменение — от −95% до +1000%' });
    newPrice = old => {
      const raw = mode === 'set' ? value : mode === 'percent' ? old * (1 + value / 100) : old + value;
      return Math.round(raw / round) * round;
    };
  }
  const store = readStore();
  if (newPrice) {
    const bad = store.products.find(p => ids.includes(p.id) && newPrice(p.price) < 1);
    if (bad) return res.status(400).json({ error: `У «${bad.name}» цена станет меньше 1 ₽` });
  }
  let count = 0;
  const pairs = [];
  const prices = [];
  store.products.forEach(p => {
    if (!ids.includes(p.id)) return;
    count++;
    pairs.push([{ ...p }, p]);
    if (newPrice) {
      const next = Math.min(10000000, newPrice(p.price));
      if (next !== p.price) prices.push({ id: p.id, name: p.name, from: p.price, to: next });
      p.price = next;
    }
    if (hidden !== undefined) {
      if (hidden) p.hidden = true;
      else delete p.hidden;
    }
    if (discountPercent !== undefined) {
      const pct = Math.min(95, Math.max(0, Number(discountPercent) || 0));
      if (pct > 0) p.discountPercent = pct;
      else delete p.discountPercent;
    }
    if (stock !== undefined) {
      if (normStock(stock)) p.stock = normStock(stock);
      else delete p.stock;
    }
  });
  const restockDue = takeRestockSubs(store, pairs);
  writeStore(store);
  sendRestockEmails(restockDue);
  res.json({ ok: true, count, prices });
});

/* ===== Catalog in Excel: export and import =====
   CSV with «;» and a UTF-8 BOM, so Russian Excel opens it straight away with columns and
   Cyrillic intact. Import only updates products that already exist (matched by ID): price,
   discount, stock quantity, availability, visibility and size options. Excel may save the
   file back in Windows-1251 and with «,» or tabs — both are understood. */
const STOCK_WORDS = { '': 'в наличии', order: 'под заказ', out: 'нет в наличии' };
const CATALOG_COLUMNS = ['ID', 'Название', 'Категория', 'Цена', 'Скидка, %', 'Остаток', 'Наличие', 'Скрыт', 'Размеры'];
function csvCell(v) {
  let str = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  return '"' + str.replace(/"/g, '""') + '"';
}
app.get('/api/admin/products/export.csv', requireAdmin, (req, res) => {
  const store = readStore();
  const rows = store.products.map(p => [
    p.id, p.name, store.categories[p.cat] || p.cat, p.price, p.discountPercent || 0,
    p.quantity === undefined ? '' : p.quantity, STOCK_WORDS[p.stock || ''], p.hidden ? 'да' : 'нет', (p.sizes || []).join(', '),
  ]);
  const csv = '\ufeff' + [CATALOG_COLUMNS, ...rows].map(r => r.map(csvCell).join(';')).join('\r\n');
  res.attachment(`two-boots-catalog-${new Date().toISOString().slice(0, 10)}.csv`);
  res.type('text/csv; charset=utf-8').send(csv);
});

function decodeSpreadsheet(buf) {
  let text = buf.toString('utf8');
  if (text.includes('\ufffd')) text = new TextDecoder('windows-1251').decode(buf);
  return text.replace(/^\ufeff/, '');
}
function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = [';', '\t', ','].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}
const yes = v => /^(да|yes|1|true|скрыт)$/i.test(String(v).trim());
const catalogUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

app.post('/api/admin/products/import', requireAdmin, catalogUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Выберите файл .csv' });
  const rows = parseCsv(decodeSpreadsheet(req.file.buffer));
  if (rows.length < 2) return res.status(400).json({ error: 'В файле нет строк с товарами' });
  // headers are matched loosely: «Скидка, %», «скидка %» and «Скидка» are the same column
  const key = h => String(h).toLowerCase().replace(/[^a-zа-яё0-9]/g, '');
  const head = rows[0].map(key);
  const col = name => head.indexOf(key(name));
  if (col('ID') === -1) return res.status(400).json({ error: 'Нет столбца «ID» — выгрузите каталог кнопкой «Скачать» и правьте этот файл' });
  const dryRun = req.query.dryRun === '1';
  const store = readStore();
  const changes = [], errors = [], pairs = [];
  rows.slice(1).forEach((r, i) => {
    const line = i + 2;
    const get = name => { const c = col(name); return c === -1 ? undefined : String(r[c] == null ? '' : r[c]).trim().replace(/^'/, ''); };
    const id = get('ID');
    const p = store.products.find(x => x.id === id);
    if (!p) { errors.push(`Строка ${line}: товар с ID «${id}» не найден`); return; }
    const before = { ...p };
    const diff = [];
    const num = v => Number(String(v).replace(/\s/g, '').replace(',', '.'));
    const price = get('Цена');
    if (price !== undefined && price !== '') {
      const n = Math.round(num(price));
      if (!(n >= 0)) { errors.push(`Строка ${line}: цена «${price}» — не число`); return; }
      if (n !== p.price) { diff.push(`цена ${p.price} → ${n}`); p.price = n; }
    }
    const disc = get('Скидка, %');
    if (disc !== undefined) {
      const n = disc === '' ? 0 : Math.round(num(disc));
      if (!(n >= 0 && n <= 95)) { errors.push(`Строка ${line}: скидка «${disc}» — от 0 до 95`); return; }
      if (n !== (p.discountPercent || 0)) { diff.push(`скидка ${p.discountPercent || 0}% → ${n}%`); if (n) p.discountPercent = n; else delete p.discountPercent; }
    }
    const stockWord = get('Наличие');
    if (stockWord !== undefined) {
      const key = Object.keys(STOCK_WORDS).find(k => STOCK_WORDS[k] === stockWord.toLowerCase()) ?? (stockWord === '' ? '' : null);
      if (key === null) { errors.push(`Строка ${line}: наличие «${stockWord}» — пишите «в наличии», «под заказ» или «нет в наличии»`); return; }
      if (key !== (p.stock || '')) { diff.push(`наличие: ${STOCK_WORDS[key]}`); if (key) p.stock = key; else delete p.stock; }
    }
    const qty = get('Остаток');
    if (qty !== undefined) {
      const q = normQuantity(qty);
      if (Number.isNaN(q)) { errors.push(`Строка ${line}: остаток «${qty}» — целое число от 0 или пусто`); return; }
      if (q !== p.quantity) { diff.push(`остаток ${p.quantity ?? '—'} → ${q ?? '—'}`); if (q === undefined) { delete p.quantity; delete p.lowStockAlerted; } else p.quantity = q; }
    }
    const hidden = get('Скрыт');
    if (hidden !== undefined && yes(hidden) !== !!p.hidden) { diff.push(yes(hidden) ? 'скрыт' : 'показан'); if (yes(hidden)) p.hidden = true; else delete p.hidden; }
    const sizes = get('Размеры');
    if (sizes !== undefined) {
      const list = parseSizes(sizes);
      if (list.join('|') !== (p.sizes || []).join('|')) { diff.push(`размеры: ${list.join(', ') || 'нет'}`); if (list.length) p.sizes = list; else delete p.sizes; }
    }
    syncStockWithQuantity(p);
    if (diff.length) { changes.push({ id, name: p.name, changes: diff }); pairs.push([before, p]); }
  });
  if (!dryRun && changes.length) {
    const restockDue = takeRestockSubs(store, pairs);
    writeStore(store);
    sendRestockEmails(restockDue);
  }
  res.json({ dryRun, changes, errors, products: store.products.length });
});

/* ===== Seller details (for the delivery note) ===== */
const SELLER_FIELDS = ['name', 'inn', 'ogrn', 'address', 'phone', 'email'];
const SELLER_DEFAULTS = { name: 'Two Boots', inn: '', ogrn: '', address: '', phone: '+7 (926) 349-75-86', email: '' };
const sellerOf = store => ({ ...SELLER_DEFAULTS, ...(store.seller || {}) });
app.get('/api/admin/seller', requireAdmin, (req, res) => res.json(sellerOf(readStore())));
app.put('/api/admin/seller', requireAdmin, (req, res) => {
  const store = readStore();
  const next = sellerOf(store);
  for (const k of SELLER_FIELDS) if (req.body[k] !== undefined) next[k] = String(req.body[k]).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (next.inn && !/^(\d{10}|\d{12})$/.test(next.inn)) return res.status(400).json({ error: 'ИНН — 10 или 12 цифр' });
  if (next.ogrn && !/^(\d{13}|\d{15})$/.test(next.ogrn)) return res.status(400).json({ error: 'ОГРН / ОГРНИП — 13 или 15 цифр' });
  if (!next.name) next.name = SELLER_DEFAULTS.name;
  store.seller = next;
  writeStore(store);
  res.json(next);
});

// 1 234 → «одна тысяча двести тридцать четыре рубля 00 копеек» (for the delivery note)
function rublesInWords(amount) {
  const rub = Math.floor(Math.abs(amount)), kop = Math.round((Math.abs(amount) - rub) * 100);
  const ones = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
  const onesF = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
  const teens = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
  const tens = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
  const hundreds = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
  const form = (n, [one, few, many]) => { const t = n % 100, u = n % 10; return t >= 11 && t <= 14 ? many : u === 1 ? one : u >= 2 && u <= 4 ? few : many; };
  const triad = (n, fem) => {
    const h = Math.floor(n / 100), t = Math.floor(n / 10) % 10, u = n % 10;
    return [hundreds[h], t === 1 ? teens[u] : tens[t], t === 1 ? '' : (fem ? onesF : ones)[u]].filter(Boolean).join(' ');
  };
  const scales = [[['', '', ''], false], [['тысяча', 'тысячи', 'тысяч'], true], [['миллион', 'миллиона', 'миллионов'], false], [['миллиард', 'миллиарда', 'миллиардов'], false]];
  const parts = [];
  let n = rub;
  for (let i = 0; n > 0 && i < scales.length; i++, n = Math.floor(n / 1000)) {
    const part = n % 1000;
    if (!part) continue;
    parts.unshift([triad(part, scales[i][1]), i ? form(part, scales[i][0]) : ''].filter(Boolean).join(' '));
  }
  const words = parts.join(' ') || 'ноль';
  return `${words[0].toUpperCase()}${words.slice(1)} ${form(rub, ['рубль', 'рубля', 'рублей'])} ${String(kop).padStart(2, '0')} ${form(kop, ['копейка', 'копейки', 'копеек'])}`;
}

/* ===== Delivery note (накладная) =====
   For the parcel or to hand over: seller, buyer, the goods with prices, the total in words and
   lines to sign. Two copies on one A4 sheet when ?copies=2. */
app.get('/admin/orders/:id/invoice', requireAdmin, (req, res) => {
  const store = readStore();
  const o = store.orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).send('Заказ не найден');
  const seller = sellerOf(store);
  const user = o.userId && store.users.find(u => u.id === o.userId);
  const money = n => (Number(n) || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const date = new Date(o.createdAt).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric' });
  const sellerLine = [seller.name, seller.inn && `ИНН ${seller.inn}`, seller.ogrn && `${seller.ogrn.length === 15 ? 'ОГРНИП' : 'ОГРН'} ${seller.ogrn}`, seller.address, seller.phone && `тел. ${seller.phone}`, seller.email].filter(Boolean).map(escHtml).join(', ');
  const buyerLine = [o.name, o.phone && `тел. ${o.phone}`, o.email || (user && user.email), [o.city, o.address].filter(Boolean).join(', ')].filter(Boolean).map(escHtml).join(', ');
  const rows = o.items.map(it => ({ name: it.name + (it.size ? ` (${it.size})` : ''), unit: 'шт.', qty: it.qty, price: it.price, sum: it.price * it.qty }));
  const delivery = Number(o.deliveryCost) || 0;
  if (delivery) rows.push({ name: `Доставка${o.delivery ? ' — ' + deliveryLabel(o) : ''}`, unit: 'усл.', qty: 1, price: delivery, sum: delivery });
  const discount = o.promo ? Number(o.promo.discount) || 0 : 0;
  const sum = rows.reduce((n, r) => n + r.sum, 0) - discount; // the goods' value; a certificate is a way to pay
  const paid = [o.giftCard && `Оплачено подарочным сертификатом: ${money(o.giftCard.amount)} ₽.`,
    o.paidAt ? `Оплачено онлайн: ${money(o.paidAmount)} ₽.` : o.total > 0 && o.status !== 'cancelled' ? `К оплате при получении: ${money(o.total)} ₽.` : ''].filter(Boolean).join('<br>');
  const one = `<section class="note">
<h1>Накладная № ${o.number} от ${date}</h1>
<table class="parties">
<tr><th>Поставщик:</th><td>${sellerLine}</td></tr>
<tr><th>Покупатель:</th><td>${buyerLine || '—'}</td></tr>
<tr><th>Основание:</th><td>Заказ № ${o.number} на сайте www.two-boots.ru</td></tr>
</table>
<table class="items"><thead><tr><th>№</th><th>Наименование товара</th><th>Ед.</th><th class="r">Кол-во</th><th class="r">Цена, ₽</th><th class="r">Сумма, ₽</th></tr></thead><tbody>
${rows.map((r, i) => `<tr><td>${i + 1}</td><td>${escHtml(r.name)}</td><td>${r.unit}</td><td class="r">${r.qty}</td><td class="r">${money(r.price)}</td><td class="r">${money(r.sum)}</td></tr>`).join('')}
</tbody><tfoot>
${discount ? `<tr><td colspan="5" class="r">Скидка по промокоду ${escHtml(o.promo.code)}:</td><td class="r">−${money(discount)}</td></tr>` : ''}
<tr class="total"><td colspan="5" class="r">Итого:</td><td class="r">${money(sum)}</td></tr>
</tfoot></table>
<p>Всего наименований ${rows.length}, на сумму ${money(sum)} ₽, без НДС<br><b>${rublesInWords(sum)}</b>${paid ? `<br>${paid}` : ''}</p>
<div class="signs">
<div>Отпустил <span class="line"></span><small>подпись / расшифровка</small></div>
<div>Получил <span class="line"></span><small>подпись / расшифровка</small></div>
</div>
<p class="muted">Товар получен в полном объёме, претензий по количеству, комплектности и внешнему виду не имею.</p>
</section>`;
  const copies = req.query.copies === '2' ? 2 : 1;
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Накладная №${o.number} — ${escHtml(seller.name)}</title>
<style>
  body{font-family:Arial,Helvetica,sans-serif;color:#000;margin:24px;font-size:12.5px;}
  h1{font-size:17px;margin:0 0 12px;border-bottom:2px solid #000;padding-bottom:6px;}
  table{border-collapse:collapse;width:100%;}
  .parties{margin-bottom:12px;} .parties th{text-align:left;width:100px;vertical-align:top;padding:2px 8px 2px 0;} .parties td{padding:2px 0;}
  .items th,.items td{border:1px solid #000;padding:4px 6px;text-align:left;vertical-align:top;}
  .items th{background:#eee;} .items tfoot td{border:none;padding:3px 6px;} .r{text-align:right!important;white-space:nowrap;}
  .total td{font-weight:700;font-size:14px;}
  .signs{display:flex;gap:40px;margin-top:22px;} .signs>div{flex:1;}
  .line{display:inline-block;width:65%;border-bottom:1px solid #000;margin-left:8px;height:14px;} .signs small{display:block;color:#555;margin:2px 0 0 80px;font-size:10px;}
  .muted{color:#444;font-size:11px;margin-top:14px;}
  .note+.note{border-top:1px dashed #888;margin-top:26px;padding-top:22px;}
  .no-print{margin-bottom:16px;display:flex;gap:10px;align-items:center;} @media print{.no-print{display:none;} body{margin:10mm;}}
</style></head><body>
<div class="no-print"><button onclick="print()">Печать</button>
<a href="?copies=${copies === 2 ? 1 : 2}">${copies === 2 ? 'Один экземпляр' : 'Два экземпляра на листе'}</a>
${seller.inn ? '' : '<span style="color:#8a2418;">Реквизиты продавца не заполнены — админка → Настройки → «Реквизиты для накладной».</span>'}</div>
${Array(copies).fill(one).join('')}
<script>window.addEventListener('load', () => setTimeout(() => print(), 300));</script>
</body></html>`);
});

/* ===== Printable order ===== */
app.get('/admin/orders/:id/print', requireAdmin, (req, res) => {
  const store = readStore();
  const o = store.orders.find(x => x.id === req.params.id);
  if (!o) return res.status(404).send('Заказ не найден');
  const user = o.userId && store.users.find(u => u.id === o.userId);
  const money = n => (n || 0).toLocaleString('ru-RU') + ' ₽';
  const date = new Date(o.createdAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const where = [o.city, o.address].filter(Boolean).join(', ');
  const row = (k, v) => v ? `<tr><th>${k}</th><td>${escHtml(v)}</td></tr>` : '';
  res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Заказ №${o.number} — Two Boots</title>
<style>
  body{font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#111;margin:28px;font-size:14px;}
  h1{font-size:22px;margin:0 0 4px;} .muted{color:#555;}
  .head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #111;padding-bottom:10px;margin-bottom:16px;}
  table{border-collapse:collapse;width:100%;margin-bottom:16px;}
  .info th{text-align:left;width:150px;font-weight:600;color:#444;vertical-align:top;padding:3px 8px 3px 0;}
  .info td{padding:3px 0;}
  .items th,.items td{border:1px solid #999;padding:6px 8px;text-align:left;}
  .items th{background:#eee;} .r{text-align:right!important;white-space:nowrap;}
  .total td{font-weight:700;font-size:16px;}
  .checks{display:flex;gap:28px;margin-top:22px;font-size:15px;} .checks span::before{content:'';display:inline-block;width:14px;height:14px;border:1.5px solid #111;margin-right:8px;vertical-align:-2px;}
  .no-print{margin-bottom:16px;} @media print{.no-print{display:none;} body{margin:12mm;}}
</style></head><body>
<div class="no-print"><button onclick="print()">Печать</button></div>
<div class="head"><div><h1>Заказ №${o.number}</h1><div class="muted">${date}${o.quick ? ' · заказ в 1 клик' : ''}</div></div>
<div style="text-align:right;"><b>Two Boots</b><br>www.two-boots.ru<br>+7 (926) 349-75-86</div></div>
<table class="info">
${row('Покупатель', o.name)}${row('Телефон', o.phone)}${row('Email', o.email || (user && user.email))}
${row('Доставка', o.delivery ? deliveryLabel(o) + (o.deliveryPrice ? ' · ' + o.deliveryPrice : '') : '')}${row('Адрес', where)}
${row('Оплата', o.paidAt ? `оплачен онлайн ${money(o.paidAmount)}` : o.payment && o.payment.method === 'online' ? 'выбрана онлайн-оплата — ещё не оплачен' : 'при получении / переводом')}${row('Трек-номер', o.trackNumber)}${row('Комментарий покупателя', o.customerComment)}${row('Заметка менеджера', o.comment)}
</table>
<table class="items"><thead><tr><th>#</th><th>Товар</th><th>Размер</th><th class="r">Кол-во</th><th class="r">Цена</th><th class="r">Сумма</th></tr></thead><tbody>
${o.items.map((it, i) => `<tr><td>${i + 1}</td><td>${escHtml(it.name)}</td><td>${escHtml(it.size || '—')}</td><td class="r">${it.qty}</td><td class="r">${money(it.price)}</td><td class="r">${money(it.price * it.qty)}</td></tr>`).join('')}
${o.promo ? `<tr><td colspan="5">Промокод ${escHtml(o.promo.code)}</td><td class="r">−${money(o.promo.discount)}</td></tr>` : ''}
${o.deliveryCost ? `<tr><td colspan="5">Доставка</td><td class="r">${money(o.deliveryCost)}</td></tr>` : ''}
<tr class="total"><td colspan="5">Итого</td><td class="r">${money(o.total)}</td></tr>
</tbody></table>
<div class="checks"><span>Собран</span><span>Проверен</span><span>Упакован</span><span>Отправлен</span></div>
<script>window.addEventListener('load', () => setTimeout(() => print(), 300));</script>
</body></html>`);
});

app.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  const store = readStore();
  const idx = store.products.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Товар не найден' });
  const [removed] = store.products.splice(idx, 1);
  [removed.img, ...(removed.images || [])].forEach(removeUpload);
  store.restockSubs = store.restockSubs.filter(sub => sub.productId !== removed.id);
  writeStore(store);
  res.json({ ok: true });
});

/* ===== SPA fallback with per-page SEO tags ===== */
// Page content is rendered in the browser, but crawlers and link previews read the raw
// HTML — so the title, description, canonical, og:* tags and Schema.org data are filled
// in here. Titles mirror the setMeta() calls in index.html; keep the two in sync.
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
// Fingerprint of the storefront page this server ships. The page carries it in <meta name="build">
// and polls /api/version: a tab left open across a deploy notices it's stale and reloads, instead
// of sending the new server requests in an old format (e.g. a sign-up without the consent flag).
const BUILD_ID = crypto.createHash('sha1').update(INDEX_HTML).digest('hex').slice(0, 12);
// The admin page has its own version, so an admin tab left open across an update can say so.
const ADMIN_BUILD_ID = crypto.createHash('sha1').update(fs.readFileSync(path.join(__dirname, 'admin.html'))).digest('hex').slice(0, 12);
app.get('/api/version', (req, res) => res.set('Cache-Control', 'no-store').json({ build: BUILD_ID, admin: ADMIN_BUILD_ID }));
const DEFAULT_DESCRIPTION = 'Two Boots — экипировка для фигурного катания: чехлы для лезвий, сумки и чемоданы, скакалки и аксессуары.';
const CATALOG_DESCRIPTION = 'Экипировка и подарки для фигуристов: чемоданы, скакалки и другое — с доставкой по всей России.';

// Product descriptions may be several paragraphs with "•" lists; search snippets get one line
function plainDescription(text) {
  return String(text || '').split('\n').map(l => l.replace(/^\s*[•\-–—]\s*/, '').trim()).filter(Boolean)
    .map(l => /[.!?…:]$/.test(l) ? l : l + '.').join(' ').replace(/\s+/g, ' ');
}
function shortDescription(text, max = 160) {
  const flat = plainDescription(text);
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  return cut.slice(0, cut.lastIndexOf(' ') > 80 ? cut.lastIndexOf(' ') : cut.length).replace(/[\s,.:;—–-]+$/, '') + '…';
}
function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// aggregateRating + the latest approved reviews, for the Product JSON-LD ({} when there are none).
function productReviewsLd(store, productId) {
  const approved = (store.reviews || []).filter(r => r.productId === productId && r.status === 'approved');
  if (!approved.length) return {};
  const { avg, count } = productRatings(approved)[productId];
  return {
    aggregateRating: { '@type': 'AggregateRating', ratingValue: avg, reviewCount: count, bestRating: 5, worstRating: 1 },
    review: approved.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 5).map(r => ({
      '@type': 'Review',
      author: { '@type': 'Person', name: r.name },
      datePublished: r.createdAt.slice(0, 10),
      reviewBody: r.text,
      reviewRating: { '@type': 'Rating', ratingValue: r.rating, bestRating: 5, worstRating: 1 },
    })),
  };
}

function pageSeo(pathname, query) {
  const store = readStore();
  const { categories, products } = store;
  const url = SITE_ORIGIN + pathname;
  if (pathname === '/') {
    return { title: 'Two Boots — экипировка для фигурного катания', url, jsonLd: [{
      '@context': 'https://schema.org', '@type': 'Organization', name: 'Two Boots', url: SITE_ORIGIN + '/',
      telephone: '+7 926 349-75-86', email: 'hello@two-boots.ru',
    }] };
  }
  if (pathname === '/catalog') {
    const cat = typeof query.cat === 'string' && categories[query.cat] ? query.cat : null;
    if (!cat) return { title: 'Каталог — Two Boots', description: CATALOG_DESCRIPTION, url };
    const extras = categoryPageExtras(store, cat);
    return {
      title: `${categories[cat]} для фигурного катания — купить в Two Boots`,
      description: extras.description || `${categories[cat]} для фигурного катания — каталог Two Boots.`,
      url: `${url}?cat=${encodeURIComponent(cat)}`,
      ...(extras.bodyHtml ? { bodyHtml: extras.bodyHtml } : {}),
      ...(extras.faqLd ? { jsonLd: [extras.faqLd] } : {}),
    };
  }
  const productMatch = pathname.match(/^\/product\/([^/]+)$/);
  if (productMatch) {
    const p = products.find(x => x.id === productMatch[1] && !x.hidden);
    if (!p) return { status: 404, title: 'Товар не найден — Two Boots', url };
    const image = absoluteImageUrl(p.img || (p.images || [])[0]);
    const crumbs = [{ name: 'Каталог', item: `${SITE_ORIGIN}/catalog` }];
    if (categories[p.cat]) crumbs.push({ name: categories[p.cat], item: `${SITE_ORIGIN}/catalog?cat=${encodeURIComponent(p.cat)}` });
    crumbs.push({ name: p.name, item: url });
    return {
      title: `${p.name} — Two Boots`, description: shortDescription(p.desc), url, image,
      jsonLd: [
        {
          '@context': 'https://schema.org', '@type': 'Product',
          name: p.name, description: plainDescription(p.desc), sku: p.id,
          ...(image ? { image: [...new Set([image, ...(p.images || []).map(absoluteImageUrl)])] } : {}),
          brand: { '@type': 'Brand', name: 'Two Boots' },
          ...productReviewsLd(store, p.id),
          offers: {
            '@type': 'Offer', url, priceCurrency: 'RUB', price: unitPrice(p),
            availability: `https://schema.org/${isPreorder(p) ? 'PreOrder' : ({ order: 'BackOrder', out: 'OutOfStock' })[p.stock] || 'InStock'}`, itemCondition: 'https://schema.org/NewCondition',
          },
        },
        {
          '@context': 'https://schema.org', '@type': 'BreadcrumbList',
          itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.name, item: c.item })),
        },
      ],
    };
  }
  const staticTitles = {
    '/about': 'О бренде — Two Boots', '/contact': 'Контакты — Two Boots', '/account': 'Личный кабинет — Two Boots',
    '/privacy': 'Политика конфиденциальности — Two Boots', '/consent': 'Согласие на обработку персональных данных — Two Boots',
  };
  if (staticTitles[pathname]) return { title: staticTitles[pathname], url };
  if (pathname === '/favorites') return { title: 'Избранное — Two Boots', url, noindex: true };
  if (pathname === '/gift') return { title: 'Подарочный сертификат — Two Boots', url,
    description: 'Подарочный сертификат Two Boots на 1 000–10 000 ₽ — подарок фигуристу, который сам выберет чехлы, сумку, скакалку или аксессуары. Действует год, можно тратить частями.' };
  if (pathname === '/reviews') {
    const list = allPublicReviews(store);
    const avg = list.length ? Math.round(list.reduce((n, r) => n + r.rating, 0) / list.length * 10) / 10 : 0;
    return {
      title: 'Отзывы покупателей — Two Boots', url,
      description: list.length
        ? `Отзывы покупателей Two Boots: средняя оценка ${String(avg).replace('.', ',')} из 5 по ${list.length} отзывам — чемоданы для коньков, скакалки и аксессуары для фигуристов.`
        : 'Отзывы покупателей Two Boots о чемоданах для коньков, скакалках и аксессуарах для фигуристов.',
      bodyHtml: `<section class="block"><div class="wrap"><h1>Отзывы покупателей</h1>${list.slice(0, 50).map(r =>
        `<div class="review-item"><b>${escHtml(r.name)}</b> — ${r.rating} из 5 о <a href="/product/${escHtml(r.productId)}">${escHtml(r.productName)}</a><p>${escHtml(r.text)}</p>${r.reply ? `<blockquote><b>Ответ Two Boots:</b> ${escHtml(r.reply.text)}</blockquote>` : ''}</div>`).join('') || '<p>Отзывов пока нет.</p>'}</div></section>`,
    };
  }
  if (pathname === '/blog') {
    const list = publishedArticles(store.articles);
    if (!list.length) return { status: 404, title: 'Страница не найдена — Two Boots', url };
    return {
      title: 'Статьи — Two Boots', url,
      description: 'Советы для фигуристов и родителей: как выбрать и ухаживать за экипировкой, что взять на тренировки и соревнования.',
      bodyHtml: `<section class="block"><div class="wrap"><h1>Статьи</h1><ul>${list.map(a => `<li><a href="/blog/${escHtml(a.slug)}">${escHtml(a.title)}</a> — ${escHtml(a.description)}</li>`).join('')}</ul></div></section>`,
    };
  }
  const articleMatch = pathname.match(/^\/blog\/([^/]+)$/);
  if (articleMatch) {
    const a = publishedArticles(store.articles).find(x => x.slug === articleMatch[1]);
    if (!a) return { status: 404, title: 'Статья не найдена — Two Boots', url };
    const image = absoluteImageUrl(a.cover);
    return {
      title: `${a.title} — Two Boots`, description: a.description, url, image,
      // crawlers get the article text in the raw HTML; the SPA re-renders the same content
      bodyHtml: `<article class="block"><div class="wrap doc-page"><h1>${escHtml(a.title)}</h1>${renderArticleBody(a.body)}</div></article>`,
      jsonLd: [{
        '@context': 'https://schema.org', '@type': 'BlogPosting',
        headline: a.title, description: a.description, url,
        datePublished: (a.publishedAt || a.createdAt).slice(0, 10), dateModified: a.updatedAt.slice(0, 10),
        ...(image ? { image: [image] } : {}),
        author: { '@type': 'Organization', name: 'Two Boots', url: SITE_ORIGIN + '/' },
        publisher: { '@type': 'Organization', name: 'Two Boots', url: SITE_ORIGIN + '/' },
        mainEntityOfPage: url,
      }],
    };
  }
  if (pathname === '/delivery') {
    return { title: 'Доставка и оплата — Two Boots', url,
      description: 'Доставка СДЭК, Почтой России, Яндекс Доставкой, в пункты Ozon и Wildberries, Авито Доставкой, курьером по Москве и самовывоз. Оплата переводом, по СБП или при получении. Условия возврата.' };
  }
  if (pathname === '/reset-password') return { title: 'Новый пароль — Two Boots', url, noindex: true };
  return { status: 404, title: 'Страница не найдена — Two Boots', url };
}

const SEARCH_VERIFICATION = () => readStore().searchEngines || {};
function renderIndex(seo) {
  const title = escHtml(seo.title);
  const desc = escHtml(seo.description || DEFAULT_DESCRIPTION);
  const url = escHtml(seo.url);
  // Function replacers: a "$&" or "$1" inside product text must not be treated as a pattern.
  let html = INDEX_HTML
    .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
    .replace(/(<meta name="description" content=")[^"]*/, (_, pre) => pre + desc)
    .replace(/(<link rel="canonical" href=")[^"]*/, (_, pre) => pre + url)
    .replace(/(<meta property="og:title" content=")[^"]*/, (_, pre) => pre + title)
    .replace(/(<meta property="og:description" content=")[^"]*/, (_, pre) => pre + desc)
    .replace(/(<meta property="og:url" content=")[^"]*/, (_, pre) => pre + url);
  let extra = '';
  if (seo.image) extra += `<meta property="og:image" content="${escHtml(seo.image)}">\n`;
  if (seo.status === 404 || seo.noindex) extra += '<meta name="robots" content="noindex">\n';
  // "<" escaped so product text can never close the <script> tag early.
  if (seo.jsonLd) extra += `<script type="application/ld+json">${JSON.stringify(seo.jsonLd).replace(/</g, '\\u003c')}</script>\n`;
  extra += `<meta name="build" content="${BUILD_ID}">\n`;
  // "<" escaped so product text can never close the <script> tag early
  extra += `<script>window.__CATALOG__=${JSON.stringify(publicData(readStore())).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}</script>\n`;
  const se = SEARCH_VERIFICATION();
  if (se.google) extra += `<meta name="google-site-verification" content="${escHtml(se.google)}">\n`;
  if (se.bing) extra += `<meta name="msvalidate.01" content="${escHtml(se.bing)}">\n`;
  if (se.mailru) extra += `<meta name="pmail-verification" content="${escHtml(se.mailru)}">\n`;
  html = html.replace('</head>', () => extra + '</head>');
  if (seo.bodyHtml) html = html.replace('<main id="app"></main>', () => `<main id="app">${seo.bodyHtml}</main>`);
  return html;
}

app.get('/:file.txt', (req, res, next) => {
  const key = readStore().searchEngines.indexNowKey;
  if (req.params.file !== key) return next();
  res.type('text/plain').send(key);
});
app.get('/api/admin/search-engines', requireAdmin, (req, res) => {
  const { google, bing, mailru, indexNowKey } = readStore().searchEngines;
  res.json({ google, bing, mailru, indexNowKey, keyUrl: `${SITE_ORIGIN}/${indexNowKey}.txt`, sitemap: `${SITE_ORIGIN}/sitemap.xml`, last: indexNowLast, endpoints: INDEXNOW_ENDPOINTS.map(u => new URL(u).host) });
});
app.put('/api/admin/search-engines', requireAdmin, (req, res) => {
  const store = readStore();
  for (const k of ['google', 'bing', 'mailru']) if (req.body[k] !== undefined) store.searchEngines[k] = verificationCode(req.body[k]);
  writeStore(store);
  const { google, bing, mailru } = store.searchEngines;
  res.json({ google, bing, mailru });
});
// Sends every page in the sitemap — after connecting a search engine or a big catalog change
app.post('/api/admin/search-engines/indexnow', requireAdmin, async (req, res) => {
  if (!INDEXNOW_ENDPOINTS.length) return res.status(400).json({ error: 'Отправка отключена на этом сервере' });
  const store = readStore();
  const paths = ['/', '/catalog', ...Object.keys(pageFingerprints(store))];
  indexNowSnapshot = pageFingerprints(store);
  res.json({ last: await submitIndexNow(paths) });
});

app.get('*', (req, res) => {
  const seo = pageSeo(req.path, req.query);
  // no-cache: the browser may keep a copy but must check with the server before using it
  res.status(seo.status || 200).set('Cache-Control', 'no-cache').type('html').send(renderIndex(seo));
});

indexNowSnapshot = pageFingerprints(readStore());
app.listen(port, () => {
  console.log(`Two Boots site running on port ${port}`);
  console.log(`Data dir: ${DATA_DIR}`);
  if (!process.env.SESSION_SECRET) {
    console.warn(
      '⚠ SESSION_SECRET is not set — using the default from the public source code. ' +
      'Set SESSION_SECRET to a long random string in Railway → Variables.'
    );
  }
  const defaultPwdAdmins = readStore().admins.filter(a => verifyPassword(DEFAULT_ADMIN_PASSWORD, a.passwordHash));
  if (defaultPwdAdmins.length) {
    console.warn(
      `⚠ Admin(s) ${defaultPwdAdmins.map(a => a.username).join(', ')} still use the default password ` +
      '"changeme123" — anyone can log in to /admin. Change it in the admin panel (Администраторы → Пароль).'
    );
  }
  if (!process.env.DATA_DIR) {
    console.warn(
      '⚠ DATA_DIR is not set — data is stored inside the container and will be LOST on the next ' +
      'redeploy/restart (added admins, categories, products, uploaded photos, discounts). ' +
      'Attach a Volume in Railway and set DATA_DIR to its mount path (e.g. /data) to persist it.'
    );
  }
  if (!mailTransport) {
    console.warn(
      '⚠ SMTP is not configured — order confirmation emails will not be sent. ' +
      'Set SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS (and optionally MAIL_FROM) to enable them.'
    );
  }
  if (!BOTORDER_URL || !BOTORDER_SECRET) {
    console.warn(
      '⚠ Order-desk bot (twoboots-botorder) is not configured — orders won\'t be forwarded there. ' +
      'Set BOTORDER_URL and BOTORDER_SECRET to enable it.'
    );
  }
  if ((!BOTORDER_URL || !BOTORDER_SECRET) && (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID)) {
    console.warn(
      '⚠ Telegram is not configured — new-order notifications will not be sent there. ' +
      'Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable them.'
    );
  }
  if (!WHATSAPP_CALLMEBOT_APIKEY) {
    console.warn(
      '⚠ WhatsApp (CallMeBot) is not configured — new-order notifications will not be sent there. ' +
      'Set WHATSAPP_CALLMEBOT_APIKEY to enable them (get a free key by messaging CallMeBot on WhatsApp).'
    );
  }
});
