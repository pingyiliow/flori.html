// POST /api/webhook
// Receives Shopify order webhooks and saves to Supabase

import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { toE164MY, buildTemplate, firstNameOf, statusUrlSuffix } from './notify.js';

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;

// Parse a free-text delivery date into an ISO 'YYYY-MM-DD' string (or null).
// Mirrors pd() in flori.html so the `due_on` date column the app filters on stays
// consistent whether an order arrives via webhook or is saved in the app.
const _MN = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
function parseDueOn(s) {
  if (!s) return null;
  s = String(s).trim();
  const iso = (y, mo, d) => `${y}-${String(mo + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const yr = new Date().getFullYear();
  let m;
  // ISO (with or without time)
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);                       if (m) return iso(+m[1], +m[2] - 1, +m[3]);
  // D/M/YYYY · D-M-YYYY · D.M.YYYY
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);      if (m) return iso(+m[3], +m[2] - 1, +m[1]);
  // D/M/YY
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2})$/);      if (m) return iso(2000 + +m[3], +m[2] - 1, +m[1]);
  // [Weekday ,] D Mon YYYY  (handles "Wed, 9 Jul 2025" and "Friday , 29 May 2026")
  m = s.match(/(?:[A-Za-z]+\s*,?\s+)?(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  if (m) { const mo = _MN[m[2].toLowerCase().slice(0, 3)]; if (mo != null) return iso(+m[3], mo, +m[1]); }
  // Mon D, YYYY
  m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) { const mo = _MN[m[1].toLowerCase().slice(0, 3)]; if (mo != null) return iso(+m[3], mo, +m[2]); }
  // D/M (no year) → current year
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})$/);                    if (m) return iso(yr, +m[2] - 1, +m[1]);
  // D Mon (no year) → current year
  m = s.match(/^(\d{1,2})\s+([A-Za-z]+)$/);
  if (m) { const mo = _MN[m[2].toLowerCase().slice(0, 3)]; if (mo != null) return iso(yr, mo, +m[1]); }
  return null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  // Lalamove delivery webhook — a different product from Shopify order webhooks, folded here
  // to stay under Vercel's function limit. Registered in the Lalamove dashboard as:
  //   <site>/api/webhook?src=lalamove&key=<LALAMOVE_WEBHOOK_SECRET>
  if (req.query && req.query.src === 'lalamove') {
    if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Supabase env missing' });
    return handleLalamoveWebhook(req, res, createClient(SB_URL, SB_KEY));
  }

  const topic = req.headers['x-shopify-topic'] || '';
  const order = req.body;

  if (!order || !order.id) return res.status(400).json({ error: 'No order data' });

  if (!SB_URL || !SB_KEY) {
    console.error('Missing Supabase env vars');
    return res.status(500).json({ error: 'Add SUPABASE_URL and SUPABASE_SERVICE_KEY to Vercel env vars' });
  }

  const sb = createClient(SB_URL, SB_KEY);

  // Customer-topic webhooks (customers/create, customers/update, customers/delete)
  // carry a Shopify CUSTOMER object, not an order. This is the Shopify→BloomFlow half
  // of two-way customer sync: route them to the CRM handler and return before any of
  // the order logic below (which would otherwise misread a customer id as an order id).
  if (topic.startsWith('customers/')) {
    return await handleCustomerWebhook(res, req.body, sb, topic);
  }

  // Order cancelled in Shopify (orders/cancelled, or an update carrying cancelled_at):
  // it shouldn't live in BloomFlow, so remove it and stop here.
  if (topic === 'orders/cancelled' || order.cancelled_at) {
    await sb.from('orders').delete().eq('id', String(order.id));
    console.log(`[Webhook] ${order.name} cancelled → removed from BloomFlow`);
    return res.status(200).json({ ok: true, cancelled: true, order: order.name });
  }

  const attrs   = order.note_attributes || [];
  const getAttr = k => attrs.find(a => a.name?.toLowerCase() === k.toLowerCase())?.value || '';

  const dueDate = getAttr('Order Due Date') ||
                  getAttr('Translated Order Due Date') ||
                  getAttr('Delivery Date') ||
                  getAttr('Delivery Day') ||
                  getAttr('Due Date') || null;

  let dueTime = getAttr('Order Due Time') ||
                  getAttr('Translated Order Due Time') ||
                  getAttr('Delivery Time') || null;
  // Courier orders (Shipping / Standard Courier / 邮寄 / 快递 ...): mark the due time the way the
  // website does, so BloomFlow lists them under Courier, and tag the order Shipping in Shopify.
  const COURIER_RE = /邮寄|快递|寄送|shipping|courier|postage|poslaju|gdex/i;
  const _tags = String(order.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  const _ft = getAttr('Order Fulfillment Type') || getAttr('Type Of Order') || '';
  const isCourier = COURIER_RE.test(dueTime || '') || (_ft ? COURIER_RE.test(_ft)
    : ((order.shipping_lines || []).some(l => /courier|邮寄|快递|poslaju|gdex/i.test(String(l.title || ''))) || _tags.some(t => /^(shipping|courier|邮寄|快递)$/i.test(t))));
  if (isCourier) dueTime = COURIER_RE.test(dueTime || '') ? (String(dueTime).replace(/邮寄\s*/g, '').trim() || 'Shipping') : (dueTime ? dueTime + ', Shipping' : 'Shipping');

  // Parse the free-text due_date into a real ISO date for the `due_on` column, so
  // BloomFlow can window/filter orders server-side by date (mirrors pd() in flori.html).
  // Without this, date filters on due_date are lexical string compares and over-fetch.
  const due_on = parseDueOn(dueDate);

  const typeRaw = (getAttr('Order Fulfillment Type') || getAttr('Type Of Order') || '').toLowerCase();
  const type    = /pick|collect|store pick/.test(typeRaw) ? 'pickup' : 'delivery';
  const fulfilled = order.fulfillment_status === 'fulfilled';

  const lineItems = (order.line_items || []).map(i => {
    const li = {
      _cq:      (i.current_quantity != null ? i.current_quantity : i.quantity),   // 0 = removed by an order edit
      title:    i.title,
      quantity: i.quantity,
      price:    i.price,
      // Unit price after discounts (price stays the list price, as in the app's sync).
      sale:     (() => { const off = (i.discount_allocations || []).reduce((s, d) => s + (parseFloat(d && d.amount) || 0), 0); const p = parseFloat(i.price), q = i.quantity || 1;
                         return (off > 0.005 && p > 0) ? Math.max(0, p - off / q).toFixed(2) : null; })(),
      currency: order.currency || 'MYR',
      image:    i.image?.src || null,
      variantTitle: i.variant_title || null,   // e.g. "10 Stalks / Red Roses"
      sku:      i.sku || null,
    };
    // Per-item BloomFlow photos (draft line-item attribute → order line-item property):
    // each product keeps ITS OWN photos instead of everything landing on the first item.
    const prop = (i.properties || []).find(p => p && p.name === '_bf_photos');
    const urls = prop && prop.value ? String(prop.value).split(',').map(s => s.trim()).filter(u => /^https?:\/\//.test(u)) : [];
    if (urls.length) { li.images = urls; li.image = urls[0]; }
    // Visible line-item properties (card size, card message, voice message add-ons…);
    // underscore keys are internal and stay hidden.
    const props = (i.properties || []).map(p => ({ k: String((p && p.name) || '').trim(), v: String((p && p.value) || '').trim() }))
      .filter(p => p.k && p.v && p.k.charAt(0) !== '_');
    if (props.length) li.props = props;
    return li;
  });

  const customer = [
    order.customer?.first_name || '',
    order.customer?.last_name  || '',
  ].filter(Boolean).join(' ') || 'Guest';

  // Delivery address as ONE formatted line for the driver page / maps links. Keep this
  // formatter identical to _mapShopifyOrder's in flori.html so webhook + client sync
  // write the same string (no ping-pong updates between the two writers).
  const ship = order.shipping_address || null;
  const fmtAddr = s => !s ? null : [s.address1, s.address2, [s.zip, s.city].filter(Boolean).join(' '), s.province]
    .map(x => (x || '').trim()).filter(Boolean).join(', ') || null;

  // A Shopify "order updated" webhook fires for many reasons (fulfilment, notes,
  // tags…). A blind upsert would wipe state the app owns — the per-product and
  // whole-order "ready" flags, locally deleted line items, designer/priority/notes
  // and manual fields — none of which Shopify knows about. So merge into the row
  // that's already there instead of overwriting it.
  const [{ data: existing }, { data: rmRow }, { data: delRow }] = await Promise.all([
    sb.from('orders').select('*').eq('id', String(order.id)).maybeSingle(),
    sb.from('settings').select('value').eq('key', 'removed_items').maybeSingle(),
    sb.from('settings').select('value').eq('key', 'deleted_orders').maybeSingle(),
  ]);

  // Respect order-delete tombstones: if the user deleted this order in BloomFlow it
  // may still be OPEN in Shopify and keep firing update webhooks — don't resurrect it.
  const deleted = new Set((delRow && Array.isArray(delRow.value) ? delRow.value : []).map(String));
  if (deleted.has(String(order.id))) {
    console.log(`[Webhook] ${order.name} is delete-tombstoned — skipping upsert`);
    return res.status(200).json({ ok: true, skipped: 'deleted', order: order.name });
  }

  // Respect the user's line-item delete tombstones (shared settings store) so a
  // Shopify update can't resurrect a product they removed in the app.
  const removedMap = (rmRow && rmRow.value) || {};
  const removed    = new Set(removedMap[String(order.id)] || []);

  // Line items are app-managed once the order exists: the user may have edited
  // product names/prices/quantities, added photos, marked items ready, or deleted
  // some — Shopify knows none of it. So on UPDATE keep the stored line items
  // wholesale; only build from Shopify's payload on FIRST insert (new order).
  const keepStored = !!(existing && Array.isArray(existing.line_items) && existing.line_items.length);
  let mergedLineItems = keepStored
    ? existing.line_items
    : lineItems.filter(i => !removed.has(i.title) && i._cq > 0);
  // ...except lines ADDED in Shopify (order edit): append any the stored copy doesn't have
  // yet, counted per title so a 4th "wreath" next to three stored wreaths is not mistaken
  // for one of them. Lines removed by an edit (current_quantity 0) are never added.
  // Same pairing as the app (_mergeShopItems): each stored item stands for ONE live line, same
  // title and price first, then same title (a product swapped for itself at another price takes
  // the new price and keeps its photos and notes). Lines removed in Shopify drop out; app-only
  // (local) items stay; live lines nothing stands for are appended.
  if (keepStored) {
    const live = lineItems.filter(i => i._cq > 0), used = new Set(), pair = new Map();
    const P = v => Math.round((parseFloat(v) || 0) * 100);
    const take = (i, same) => { const k = live.findIndex((x, n) => !used.has(n) && x.title === i.title && (!same || P(x.price) === P(i.price))); if (k >= 0) { used.add(k); pair.set(i, live[k]); } };
    existing.line_items.forEach(i => { if (i && !i.local) take(i, true); });
    existing.line_items.forEach(i => { if (i && !i.local && !pair.has(i)) take(i, false); });
    existing.line_items.forEach(i => { if (i && i.local) take(i, false); });
    const kept = existing.line_items.filter(i => i && (pair.has(i) || i.local === true)).map(i => {
      const s = pair.get(i); if (!s || i.local || P(s.price) === P(i.price)) return i;
      return { ...i, price: s.price, ...(s.variantTitle ? { variantTitle: s.variantTitle } : {}) };
    });
    const extra = live.filter((i, n) => !used.has(n) && !removed.has(i.title));
    // A payload with no live lines at all is never trusted to empty the order.
    mergedLineItems = live.length ? [...kept, ...extra] : existing.line_items;
  }
  mergedLineItems.forEach(i => { if (i) delete i._cq; });
  // Properties are Shopify-owned: refresh them on the stored items (matched by title)
  // so add-ons show for orders that were stored before properties were captured.
  if (keepStored) {
    const byTitle = {}; lineItems.forEach(i => { if (i.props) byTitle[i.title] = i.props; });
    mergedLineItems.forEach(li => { if (li && byTitle[li.title]) li.props = byTitle[li.title]; });
    // Selling price is Shopify-owned too, except on items staff re-priced in the app (local).
    const saleBy = {}; lineItems.forEach(i => { if (!(i.title in saleBy)) saleBy[i.title] = i.sale || null; });
    mergedLineItems.forEach(li => { if (li && !li.local && (li.title in saleBy)) li.sale = saleBy[li.title]; });
  }

  // BloomFlow-added photos travel as the 'BloomFlow Photos' order attribute (durable R2
  // links). On first insert, attach them to the first line item so the daily-order card /
  // panel show them. On update the stored line items already carry the photos, so leave them.
  const bfPhotos = (getAttr('BloomFlow Photos') || '').split(',').map(s => s.trim()).filter(u => /^https?:\/\//.test(u));
  // The flat list can't say which product each photo belongs to → only trusted on a
  // single-product order (multi-item orders used to get every photo on the first item).
  if (!existing && bfPhotos.length && mergedLineItems.length === 1
      && !(mergedLineItems[0].images && mergedLineItems[0].images.length)) {
    mergedLineItems[0].images = bfPhotos;
    if (!mergedLineItems[0].image) mergedLineItems[0].image = bfPhotos[0];
  }

  // Geocode for the driver-page map — only when a key is set AND the address is new or
  // changed (normally ONE Google call per order, cached in lat/lng forever). A geocode
  // failure just means no map pin; never fails the webhook.
  const addrLine = fmtAddr(ship);
  let geo = { lat: existing ? (existing.lat ?? null) : null, lng: existing ? (existing.lng ?? null) : null };
  if (process.env.GOOGLE_MAPS_API_KEY && addrLine && (!existing || existing.address !== addrLine || existing.lat == null)) {
    try {
      const gr = await fetch('https://maps.googleapis.com/maps/api/geocode/json?address='
        + encodeURIComponent(addrLine) + '&region=my&components=country:MY&key=' + process.env.GOOGLE_MAPS_API_KEY);
      const gj = await gr.json().catch(() => ({}));
      const loc = gj && gj.results && gj.results[0] && gj.results[0].geometry && gj.results[0].geometry.location;
      if (loc && typeof loc.lat === 'number') geo = { lat: loc.lat, lng: loc.lng };
    } catch (_) {}
  }

  const row = {
    // Canonical order id = bare numeric (Shopify REST id). The GraphQL sync in
    // flori.html (syncOrders → shopId) normalizes its gids to this same shape so
    // the webhook and manual sync never create duplicate rows for one order.
    id:          String(order.id),
    name:        order.name,
    src:         'shopify',
    customer,
    product:     mergedLineItems.map(i => i.title).join(', '),
    line_items:  mergedLineItems,
    // Cover photo is app-managed (Shopify doesn't know about uploaded photos), so
    // preserve the existing row's image on update; only derive one on first insert.
    image:       existing ? (existing.image || null) : ((mergedLineItems.find(i => i.images && i.images.length)?.images[0]) || mergedLineItems.find(i => i.image)?.image || null),
    total:       order.current_total_price || order.total_price || null,
    currency:    order.currency || 'MYR',
    due_date:    dueDate,
    due_on,
    due_time:    dueTime,
    type,
    fulfilled,
    // Shopify payment status (pending / paid / partially_paid / refunded …). Shopify-owned;
    // the app's own payment record lives in paid_by / paid_at / pay_slip, never written here.
    financial_status: order.financial_status || null,
    // Delivery details for the driver page — Shopify-sourced, refreshed every webhook
    // (recipient/address edits in Shopify flow through automatically).
    recip_name:  ship?.name  || null,
    recip_phone: ship?.phone || null,
    delivery_instr: getAttr('Delivery Instructions') || getAttr('Delivery Note') || getAttr('Notes to driver') || (existing ? (existing.delivery_instr || null) : null),
    address:     addrLine,
    // Shopify-sourced fields above are refreshed; app-managed fields below are
    // preserved from the existing row (defaults only on first insert).
    ready:         existing ? existing.ready         : false,
    created_at:    order.created_at || null,
    manual_addr:   existing ? existing.manual_addr   : null,
    recipe:        existing ? existing.recipe        : [],
    designer:      existing ? existing.designer      : null,
    priority:      existing ? existing.priority      : 'normal',
    internal_note: existing ? existing.internal_note : null,
    manual_price:  existing ? existing.manual_price  : null,
    // Driver-mode fields are app-managed: a Shopify update webhook (payment, tags,
    // notes…) must never wipe the day's route plan, OTW state, or proof photo.
    lat:         geo.lat,
    lng:         geo.lng,
    otw_at:      existing ? (existing.otw_at || null)      : null,
    route_id:    existing ? (existing.route_id || null)    : null,
    route_seq:   existing ? (existing.route_seq ?? null)   : null,
    proof_photo: existing ? (existing.proof_photo || null) : null,
    updated_at:  new Date().toISOString(),
  };

  const { error } = await sb.from('orders').upsert(row, { onConflict: 'id' });

  if (error) {
    console.error('Supabase error:', error.message);
    return res.status(500).json({ error: error.message });
  }

  // CRM: keep the customers table in sync (keyed on Shopify customer id). Best-effort
  // — a CRM failure must never fail the order webhook.
  await handleCustomerSync(sb, order);

  // If this order came from a BloomFlow follow-up draft, mark that follow-up
  // "Completed" now that it's a real order. The follow-up id rides as a hidden
  // line-item property (_bloomflow_followup); older drafts carried it as a tag,
  // so fall back to that.
  let fuId = null;
  try {
    for (const li of (order.line_items || [])) {
      const p = (li.properties || []).find(x => x && x.name === '_bloomflow_followup');
      if (p && p.value) { fuId = String(p.value).trim(); break; }
    }
    if (!fuId) {
      const tags = String(order.tags || '').split(',').map(t => t.trim());
      if (tags.includes('bloomflow-followup')) fuId = tags.find(t => /^fu-/.test(t)) || null;
    }
    if (fuId) {
      // Also stamp the created order's number so it auto-shows on the completed
      // follow-up (no manual entry needed for orders exported from BloomFlow).
      const { error: fuErr } = await sb.from('followups').update({ status: 'completed', order_no: order.name || null }).eq('id', fuId);
      if (fuErr) console.error('Follow-up complete error:', fuErr.message);
      else console.log(`[Webhook] follow-up ${fuId} → completed (${order.name})`);
    }
  } catch (e) { console.error('Follow-up tag check failed:', e.message); }

  if (isCourier && !order.cancelled_at && !_tags.some(t => /^shipping$/i.test(t))) {
    try {
      const { shop, token } = await _shopAdminToken();
      const gid = order.admin_graphql_api_id || ('gid://shopify/Order/' + order.id);
      await _shopGQL(shop, token, `mutation { tagsAdd(id: ${JSON.stringify(gid)}, tags: ["Shipping"]) { userErrors { message } } }`);
    } catch (e) { console.error('[Webhook] Shipping tag failed:', e.message); }
  }

  // WhatsApp order confirmation to the buyer (once per order). Never fails the webhook.
  try { await sendOrderConfirmed(sb, order, fuId, { type, due_on, dueTime }); }
  catch (e) { console.error('[Webhook] order confirmation failed:', e.message); }

  console.log(`[Webhook] ${topic} → ${order.name} saved`);
  return res.status(200).json({ ok: true, order: order.name });
}

// WhatsApp "order confirmed" to the BUYER when a Shopify order is made. On only while the
// settings row notify_order_confirmed holds the ISO time it was switched on (orders made
// before that never get one) and NOTIFY_ENABLED is set. The button opens the BloomFlow order
// page when the order came from New Orders, else Shopify's order status page. Buyer phone
// only (customer / checkout phone, else the New Orders contact), never the recipient's.
// De-duped per order in wa_events, so the many orders/updated webhooks send nothing more.
const CONFIRM_TPL = 'orderconfirmation';
const CONFIRM_ONLINE = false;   // true = online-store orders too (button opens Shopify's status page)
const _WD = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'], _MO = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function _whenLine(type, iso, time) {
  let d = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) { const x = new Date(iso + 'T00:00:00Z'); d = _WD[x.getUTCDay()] + ', ' + x.getUTCDate() + ' ' + _MO[x.getUTCMonth()] + ' ' + x.getUTCFullYear(); }
  const at = [d, String(time || '').trim()].filter(Boolean).join(', ');
  return (type === 'pickup' ? 'Store pickup' : 'Delivery') + ': ' + (at || 'date to be confirmed');
}
async function sendOrderConfirmed(sb, order, fuId, info) {
  const WA_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID, WA_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!WA_PHONE_ID || !WA_TOKEN || !/^(1|true|yes|on)$/i.test(process.env.NOTIFY_ENABLED || '')) return;
  const { data: sw } = await sb.from('settings').select('value').eq('key', 'notify_order_confirmed').maybeSingle();
  const since = Date.parse(sw && typeof sw.value === 'string' ? sw.value : '');
  const made = Date.parse(order.created_at || '');
  if (!since || !made || made < since || Date.now() - made > 2 * 864e5) return;

  let fu = null;
  if (fuId) { const { data } = await sb.from('followups').select('id,name,contact,form_token').eq('id', fuId).maybeSingle(); fu = data || null; }
  // For now only orders made from New Orders; online-store orders follow once these run well.
  if (!fu && !CONFIRM_ONLINE) return;
  const orderId = String(order.id), orderNo = order.name || ('#' + orderId);
  const log = row => sb.from('wa_notifications').insert({ order_id: orderId, order_no: orderNo, template: CONFIRM_TPL, created_at: new Date().toISOString(), ...row }).then(() => {}, () => {});
  const to = toE164MY((order.customer && order.customer.phone) || order.phone || (fu && fu.contact));
  if (!to) return;   // no buyer phone: Shopify's own email still goes out
  // Claimed first: orders/create and orders/updated can arrive together.
  const { error: dup } = await sb.from('wa_events').insert({ event_id: orderId + ':order_confirmed:wa' });
  if (dup) return;

  let btn = '';
  if (fu) {
    let tok = String(fu.form_token || '');
    if (!/^[A-Za-z0-9]{10,64}$/.test(tok)) {
      tok = crypto.randomBytes(16).toString('hex');
      const { error } = await sb.from('followups').update({ form_token: tok }).eq('id', fu.id);
      if (error) tok = '';
    }
    // bambooflorist.com.my/order?t=… (Shopify page) — on the old button base the same path is
    // forwarded there by vercel.json.
    if (tok) btn = 'order?t=' + tok;
  }
  if (!btn) { const s = statusUrlSuffix(order); if (s) btn = 's/' + s; }
  if (!btn) { await log({ phone: to, status: 'skip', error: 'no_order_link' }); return; }
  const c = order.customer || {};
  const name = String(c.first_name || '').trim() || (fu && String(fu.name || '').trim().split(/\s+/)[0]) || firstNameOf(order);
  const vars = { name, orderNo, when: _whenLine(info.type, info.due_on, info.dueTime), btnParam: btn };
  let err = null, id = null;
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTemplate(to, CONFIRM_TPL, vars)),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) err = (j && j.error && j.error.message) || ('HTTP ' + r.status);
    else id = j && j.messages && j.messages[0] && j.messages[0].id;
  } catch (e) { err = e.message; }
  await log(err ? { phone: to, status: 'error', error: err } : { phone: to, status: 'sent', meta_message_id: id || null });
  if (fu) {
    try {
      await fetch(process.env.SUPABASE_URL + '/realtime/v1/api/broadcast', { method: 'POST',
        headers: { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ topic: 'bf-live', event: 'chg', payload: { t: 'followups' } }] }) });
    } catch (_) {}
  }
}

// Collect an email onto a customer's email list (customers.emails text[]), keyed by
// Shopify customer id, keeping the primary + all previously seen, de-duped.
// Best-effort: no-ops if the emails column isn't there yet (SQL not run).
async function collectEmail(sb, sid, newEmail){
  if (!newEmail) return;
  try {
    const { data } = await sb.from('customers').select('email, emails').eq('shopify_customer_id', sid).maybeSingle();
    const seen=new Set(), out=[];
    [...(data&&data.email?[data.email]:[]), ...(data&&Array.isArray(data.emails)?data.emails:[]), newEmail]
      .forEach(e=>{ e=(e||'').trim(); if(e){ const k=e.toLowerCase(); if(!seen.has(k)){ seen.add(k); out.push(e); } } });
    await sb.from('customers').update({ emails: out }).eq('shopify_customer_id', sid);
  } catch (e) { console.error('email collect (emails column?):', e.message); }
}

// CRM customer sync — upsert the customers table keyed on the Shopify customer id
// (the stable identity). Phone is just an attribute (the customer's OWN phone, never
// a recipient/shipping number). Preserves CRM-owned fields (tag, birthday, prefs,
// notes) by only writing Shopify-sourced columns; first_order_at is set once.
async function handleCustomerSync(sb, order) {
  try {
    const c = order.customer;
    if (!c || c.id == null) return;                   // need the Shopify customer id (our key)
    const sid = String(c.id);
    const phone = c.phone || order.billing_address?.phone || null;   // own/sender phone, not recipient

    const { data: existing } = await sb.from('customers')
      .select('id, first_order_at, order_source').eq('shopify_customer_id', sid).maybeSingle();

    const row = {
      shopify_customer_id: sid,
      name: `${c.first_name || ''} ${c.last_name || ''}`.trim() || null,
      email: c.email || order.email || null,
      last_order_at: order.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    if (phone)                   row.phone = phone;   // never overwrite a phone with null
    if (c.orders_count != null)  row.total_orders = c.orders_count;
    if (c.total_spent != null)   row.total_spend  = parseFloat(c.total_spent) || 0;
    if (!existing || !existing.first_order_at) row.first_order_at = order.created_at || new Date().toISOString();
    // Platform: online store vs draft order; 'mixed' if the customer has used both.
    const thisSrc = /draft/i.test(order.source_name || '') ? 'draft' : 'online';
    row.order_source = (existing && existing.order_source && existing.order_source !== thisSrc) ? 'mixed' : thisSrc;

    const { error } = await sb.from('customers').upsert(row, { onConflict: 'shopify_customer_id' });
    if (error) console.error('CRM customer sync error:', error.message);
    await collectEmail(sb, sid, c.email || order.email);   // keep every email this customer has used
  } catch (e) {
    console.error('handleCustomerSync failed:', e.message);
  }
}

// Two-way customer sync, Shopify→BloomFlow. Fired by the customers/create,
// customers/update and customers/delete webhooks; the body is a Shopify CUSTOMER
// object (not an order). We mirror only Shopify-OWNED fields into the customers
// table keyed on shopify_customer_id. CRM-owned columns (tag, source, order_source,
// birthday, anniversary, notes, preferences) are simply NOT written here, and a
// PostgREST upsert only updates the columns present in the row — so those values are
// preserved on conflict and there is no clobber loop with the BloomFlow→Shopify
// write-back (pushCustomerToShopify). Always returns 200 so Shopify won't hammer
// retries on a transient CRM error; the error is logged for us instead.
async function handleCustomerWebhook(res, c, sb, topic) {
  try {
    if (!c || c.id == null) return res.status(200).json({ ok: true, skipped: 'no customer id' });
    const sid = String(c.id);

    // Deletion: drop the row so the customer disappears from BloomFlow live.
    if (topic === 'customers/delete') {
      const { error } = await sb.from('customers').delete().eq('shopify_customer_id', sid);
      if (error) console.error('Customer webhook delete error:', error.message);
      console.log(`[Webhook] ${topic} → customer ${sid} removed from BloomFlow`);
      return res.status(200).json({ ok: true, deleted: sid });
    }

    const ad = c.default_address || (Array.isArray(c.addresses) ? c.addresses[0] : null) || {};
    // The customer's OWN phone. On a customer webhook default_address is the
    // customer's own saved address (not a gift recipient), so its phone is a safe
    // fallback for the contact number.
    const phone = c.phone || c.default_phone_number || ad.phone || null;

    const row = {
      shopify_customer_id: sid,
      updated_at: new Date().toISOString(),
    };
    // Only write fields Shopify actually provides, so a sparse webhook payload can
    // never null out a value BloomFlow already has (name/email/phone/address).
    const nm = `${c.first_name || ''} ${c.last_name || ''}`.trim();
    if (nm)                      row.name         = nm;
    if (c.email)                 row.email        = c.email;
    if (phone)                   row.phone        = phone;
    if (c.orders_count != null)  row.total_orders = c.orders_count;
    if (c.total_spent != null)   row.total_spend  = parseFloat(c.total_spent) || 0;
    if (ad.address1)             row.address1     = ad.address1;
    if (ad.address2)             row.address2     = ad.address2;
    if (ad.city)                 row.city         = ad.city;
    if (ad.province)             row.state        = ad.province;
    if (ad.zip)                  row.zip          = ad.zip;
    if (ad.country)              row.country      = ad.country;

    const { error } = await sb.from('customers').upsert(row, { onConflict: 'shopify_customer_id' });
    if (error) {
      console.error('Customer webhook upsert error:', error.message);
      return res.status(200).json({ ok: false, error: error.message });
    }
    await collectEmail(sb, sid, c.email);                  // keep every email this customer has used
    console.log(`[Webhook] ${topic} → customer ${sid} (${row.name || 'no name'}) synced`);
    return res.status(200).json({ ok: true, customer: sid });
  } catch (e) {
    console.error('handleCustomerWebhook failed:', e.message);
    return res.status(200).json({ ok: true, error: e.message });
  }
}

/* ─── Lalamove delivery webhook ─────────────────────────────────────────────
   On ORDER_STATUS_CHANGED → COMPLETED: find the BloomFlow order carrying this Lalamove
   booking, mark it delivered, store the proof-of-delivery photo if the payload carried one,
   fulfil it in Shopify (durable "delivered"), and have /api/notify-manual send the buyer the
   delivered message + photo (reusing the tested notification path). Every external step is
   best-effort so a partial failure still records what it can and ACKs Lalamove (200).         */
async function handleLalamoveWebhook(req, res, sb) {
  const secret = process.env.LALAMOVE_WEBHOOK_SECRET || '';
  const key = (req.query && req.query.key) || '';
  if (!secret) return res.status(501).json({ error: 'lalamove webhook not configured (set LALAMOVE_WEBHOOK_SECRET)' });
  if (key !== secret) return res.status(401).json({ error: 'bad key' });

  const p = (req.body && typeof req.body === 'object') ? req.body : {};
  const data = p.data || {};
  const lo = data.order || data || {};
  const lalaId = String(lo.orderId || data.orderId || p.orderId || '').trim();
  const status = String(lo.status || data.status || '').toUpperCase();
  if (!lalaId) return res.status(200).json({ ok: true, ignored: 'no orderId' });
  if (status !== 'COMPLETED') return res.status(200).json({ ok: true, ignored: status || 'no status' });

  let row;
  try { const q = await sb.from('orders').select('*').eq('lalamove_order_id', lalaId).maybeSingle(); row = q.data; }
  catch (e) { return res.status(200).json({ ok: false, error: 'lookup: ' + e.message }); }
  if (!row) return res.status(200).json({ ok: true, skipped: 'no order for ' + lalaId });

  // Idempotency — process a given Lalamove completion once (wa_events.event_id is unique).
  const { error: dupErr } = await sb.from('wa_events').insert({ event_id: `${row.id}:lala_completed` });
  if (dupErr) return res.status(200).json({ ok: true, deduped: true });

  const photos = [...new Set(_lalaPodFromPayload(lo).concat(_lalaPodFromPayload(data)))];

  // 1) Mark delivered + store proof on the row (service key → clobber-safe app fields).
  const patch = { fulfilled: true, ready: true, delivered_at: new Date().toISOString(), delivered_by: 'Lalamove' };
  if (photos.length) { patch.proof_photos = photos; patch.proof_photo = photos[0]; }
  try { await sb.from('orders').update(patch).eq('id', row.id); } catch (e) { console.error('[lala] row update:', e.message); }

  // 2) Fulfil in Shopify (durable "delivered") — best-effort, only for real Shopify orders.
  let shopFulfilled = false;
  if (/^\d+$/.test(String(row.id))) { try { shopFulfilled = await _shopifyFulfillOrder(String(row.id)); } catch (e) { console.error('[lala] fulfil:', e.message); } }

  // 3) Notify the buyer with the proof photo, via the tested notify-manual path.
  let notified = null;
  if (/^\d+$/.test(String(row.id)) && process.env.INTERNAL_NOTIFY_SECRET) {
    try {
      const nr = await fetch(`https://${req.headers.host}/api/notify-manual`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: String(row.id), stage: 'delivered', photoUrl: photos[0] || '', photoUrls: photos, internalSecret: process.env.INTERNAL_NOTIFY_SECRET }),
      });
      notified = await nr.json().catch(() => null);
    } catch (e) { console.error('[lala] notify:', e.message); }
  }
  console.log(`[lala] ${row.name || row.id} COMPLETED → delivered (photos ${photos.length}, shopify ${shopFulfilled})`);
  return res.status(200).json({ ok: true, order: row.name, photos: photos.length, shopFulfilled, notified });
}

// Pull any proof-of-delivery image url(s) out of a Lalamove payload object. POD-specific
// fields take any https url (their proof urls often lack a file extension); a generic image
// scan is the fallback. The tracking/share link is never counted as a proof photo.
function _lalaPodFromPayload(o) {
  if (!o || typeof o !== 'object') return [];
  const out = [];
  const podScan = v => { if (!v) return; if (typeof v === 'string') { if (/^https?:\/\//i.test(v)) out.push(v); } else if (Array.isArray(v)) v.forEach(podScan); else if (typeof v === 'object') Object.values(v).forEach(podScan); };
  [o.proofOfDelivery, o.pod, o.proof, o.deliveryProof, o.signature, o.signatures, o.photos, o.photo].forEach(podScan);
  if (o.metadata) podScan(o.metadata.proofOfDelivery || o.metadata.pod || o.metadata.proof);
  const imgScan = v => { if (!v) return; if (typeof v === 'string') { if (/^https?:\/\/[^\s]+\.(jpg|jpeg|png|webp|gif|heic)(\?|#|$)/i.test(v)) out.push(v); } else if (Array.isArray(v)) v.forEach(imgScan); else if (typeof v === 'object') Object.values(v).forEach(imgScan); };
  imgScan(o);
  const share = o.shareLink || o.trackingLink || '';
  return [...new Set(out)].filter(u => u && u !== share);
}

// Shopify fulfillment via client_credentials token + the same GraphQL the app's fulfillInShopify uses.
let _shopTok = null, _shopTokShop = null, _shopTokExp = 0;
async function _shopAdminToken() {
  const shop = String(process.env.SHOPIFY_SHOP || '').replace(/^https?:\/\//, '').replace(/\/+$/, '').toLowerCase();
  if (!shop) throw new Error('SHOPIFY_SHOP missing');
  const now = Date.now();
  if (_shopTok && _shopTokShop === shop && now < _shopTokExp) return { shop, token: _shopTok };
  const id = process.env.SHOPIFY_CLIENT_ID, secret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!id || !secret) throw new Error('SHOPIFY_CLIENT_ID/SECRET missing');
  const r = await fetch(`https://${shop}/admin/oauth/access_token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }).toString() });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(j.error_description || j.error || 'no access_token');
  _shopTok = j.access_token; _shopTokShop = shop; _shopTokExp = now + (j.expires_in ? j.expires_in * 1000 - 60000 : 3600000);
  return { shop, token: _shopTok };
}
async function _shopGQL(shop, token, query) {
  const r = await fetch(`https://${shop}/admin/api/2025-01/graphql.json`, { method: 'POST', headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = await r.json().catch(() => ({}));
  if (j.errors) throw new Error(JSON.stringify(j.errors).slice(0, 160));
  return j.data || {};
}
async function _shopifyFulfillOrder(numericId) {
  const { shop, token } = await _shopAdminToken();
  const gid = `gid://shopify/Order/${numericId}`;
  const d = await _shopGQL(shop, token, `{ order(id:"${gid}"){ fulfillmentOrders(first:10){ edges{ node{ id status } } } } }`);
  const nodes = ((d.order && d.order.fulfillmentOrders && d.order.fulfillmentOrders.edges) || []).map(e => e.node);
  const open = nodes.filter(n => n.status !== 'CLOSED' && n.status !== 'CANCELLED');
  if (!open.length) return true;   // already fulfilled / nothing open
  const byFO = open.map(n => `{ fulfillmentOrderId: "${n.id}" }`).join(', ');
  const res = await _shopGQL(shop, token, `mutation { fulfillmentCreate(fulfillment: { notifyCustomer: false, lineItemsByFulfillmentOrder: [${byFO}] }) { fulfillment { id status } userErrors { field message } } }`);
  const ue = (res.fulfillmentCreate && res.fulfillmentCreate.userErrors) || [];
  if (ue.length) throw new Error(ue.map(e => e.message).join('; '));
  return true;
}
