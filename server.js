require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const PAYU_KEY = (process.env.PAYU_KEY || '').trim();
const PAYU_SALT = (process.env.PAYU_SALT || '').trim();
const PAYU_BASE_URL =
  (process.env.PAYU_ENV || 'test').toLowerCase() === 'live'
    ? 'https://secure.payu.in/_payment'
    : 'https://test.payu.in/_payment';

// Middleware: Verify Supabase JWT & Admin Email
async function requireAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Missing authorization token' });

    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }
    if (
      process.env.ADMIN_EMAIL &&
      data.user.email.toLowerCase() !== process.env.ADMIN_EMAIL.toLowerCase()
    ) {
      return res.status(403).json({ error: 'Forbidden: Admin access required' });
    }
    req.adminUser = data.user;
    next();
  } catch (err) {
    res.status(500).json({ error: 'Authentication check failed' });
  }
}


// In-memory fallback for store settings (used if store_settings table isn't created yet)
let memorySettings = {
  shippingFee: Math.max(0, Number(process.env.SHIPPING_FEE ?? 199)),
  freeShippingThreshold: Math.max(0, Number(process.env.FREE_SHIPPING_THRESHOLD ?? 3999))
};

async function getStoreSettings() {
  try {
    const { data, error } = await supabaseAdmin
      .from('store_settings')
      .select('shipping_fee, free_shipping_threshold')
      .eq('id', 'default')
      .single();
    if (!error && data) {
      memorySettings = {
        shippingFee: Number(data.shipping_fee),
        freeShippingThreshold: Number(data.free_shipping_threshold)
      };
      return memorySettings;
    }
  } catch (e) {}
  return memorySettings;
}

// Public Config for Frontend (safe keys only)
app.get('/api/config', (req, res) => {
  res.json({
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY
  });
});

// Customer: List Logged-in Customer's Orders by verified Supabase email
app.get('/api/my-orders', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Please sign in to view your orders' });

    const { data: userData, error: authErr } = await supabaseAdmin.auth.getUser(token);
    if (authErr || !userData?.user?.email) {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }

    const { data: orders, error } = await supabaseAdmin
      .from('orders')
      .select('order_number, customer_name, customer_email, customer_phone, shipping_address, subtotal, discount, shipping, total, promo_code, payment_status, fulfillment_status, created_at, order_items(product_title, size, quantity, unit_price)')
      .ilike('customer_email', userData.user.email)
      .order('created_at', { ascending: false });

    if (error) return res.status(500).json({ error: error.message });
    res.json(orders || []);
  } catch (err) {
    res.status(500).json({ error: 'Could not fetch orders' });
  }
});



// Public: Fetch Receipt / Bill by Order Number
app.get('/api/orders/receipt/:orderNumber', async (req, res) => {
  try {
    const { data: order, error } = await supabaseAdmin
      .from('orders')
      .select('order_number, customer_name, customer_email, customer_phone, shipping_address, subtotal, discount, shipping, total, promo_code, payment_status, fulfillment_status, razorpay_payment_id, created_at, order_items(product_title, size, quantity, unit_price)')
      .eq('order_number', req.params.orderNumber)
      .single();

    if (error || !order) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    res.json(order);
  } catch (err) {
    res.status(500).json({ error: 'Could not load invoice' });
  }
});

// Public: Store Settings (Shipping Fee & Free Shipping Threshold)
app.get('/api/settings', async (req, res) => {
  const settings = await getStoreSettings();
  res.json(settings);
});

// Public: List Active Products
app.get('/api/products', async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('*')
    .eq('active', true)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Public: Create Order & Generate PayU Payment Payload (server-side price calculation)
app.post('/api/orders/create-payu-order', async (req, res) => {
  try {
    if (!PAYU_KEY || !PAYU_SALT) {
      return res.status(500).json({ error: 'PayU keys are not configured on the server yet.' });
    }

    const { customer, items, promoCode } = req.body;
    if (!customer?.name || !customer?.email || !customer?.phone || !customer?.address) {
      return res.status(400).json({ error: 'All customer shipping fields are required' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Cart cannot be empty' });
    }

    const productIds = items.map(i => i.productId);
    const { data: dbProducts, error: prodErr } = await supabaseAdmin
      .from('products')
      .select('id, title, price, stock, active')
      .in('id', productIds);

    if (prodErr) return res.status(500).json({ error: prodErr.message });

    let subtotal = 0;
    const verifiedItems = [];

    for (const item of items) {
      const prod = dbProducts.find(p => p.id === item.productId && p.active);
      if (!prod) return res.status(400).json({ error: `Product not found: ${item.productId}` });
      const qty = Math.max(1, parseInt(item.qty, 10) || 1);
      if (prod.stock < qty) {
        return res.status(400).json({ error: `Insufficient stock for ${prod.title}` });
      }
      subtotal += prod.price * qty;
      verifiedItems.push({
        product_id: prod.id,
        product_title: prod.title,
        size: item.size || 'M',
        quantity: qty,
        unit_price: prod.price
      });
    }

    const cleanPromo = (promoCode || '').trim().toUpperCase();
    const discount = cleanPromo === 'NAYRAV10' ? Math.round(subtotal * 0.1) : 0;
    const afterDiscount = subtotal - discount;
    const { shippingFee, freeShippingThreshold } = await getStoreSettings();
    const isFree = shippingFee === 0 || (freeShippingThreshold > 0 && afterDiscount >= freeShippingThreshold);
    const shipping = isFree ? 0 : shippingFee;
    const total = afterDiscount + shipping;

    const txnid = 'VLR' + Date.now();
    const orderNumber = 'VLR-' + Math.floor(100000 + Math.random() * 900000);

    const { data: orderRow, error: orderErr } = await supabaseAdmin
      .from('orders')
      .insert({
        order_number: orderNumber,
        customer_name: customer.name,
        customer_email: customer.email,
        customer_phone: customer.phone,
        shipping_address: customer.address,
        subtotal,
        discount,
        shipping,
        total,
        promo_code: discount > 0 ? cleanPromo : null,
        razorpay_order_id: txnid,
        payment_status: 'pending'
      })
      .select()
      .single();

    if (orderErr) return res.status(500).json({ error: orderErr.message });

    const itemsToInsert = verifiedItems.map(vi => ({ ...vi, order_id: orderRow.id }));
    const { error: itemsErr } = await supabaseAdmin.from('order_items').insert(itemsToInsert);
    if (itemsErr) return res.status(500).json({ error: itemsErr.message });

    const amountStr = Number(total).toFixed(2);
    const productinfo = `NAYRAV Order ${orderNumber}`;
    const firstname = customer.name.trim().split(/\s+/)[0] || 'Customer';
    const email = customer.email.trim();
    const phone = customer.phone.trim();

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.get('host');
    const origin = `${protocol}://${host}`;

    const hashString = `${PAYU_KEY}|${txnid}|${amountStr}|${productinfo}|${firstname}|${email}|||||||||||${PAYU_SALT}`;
    const hash = crypto.createHash('sha512').update(hashString).digest('hex');

    res.json({
      payuUrl: PAYU_BASE_URL,
      params: {
        key: PAYU_KEY,
        txnid,
        amount: amountStr,
        productinfo,
        firstname,
        email,
        phone,
        surl: `${origin}/api/orders/payu-success`,
        furl: `${origin}/api/orders/payu-failure`,
        hash
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to create PayU order' });
  }
});

// Public: PayU Success Callback (verifies SHA-512 reverse hash)
app.post('/api/orders/payu-success', async (req, res) => {
  try {
    const {
      status,
      txnid,
      amount,
      productinfo,
      firstname,
      email,
      mihpayid,
      hash
    } = req.body;

    const reverseString = `${PAYU_SALT}|${status}|||||||||||${email}|${firstname}|${productinfo}|${amount}|${txnid}|${PAYU_KEY}`;
    const expectedHash = crypto.createHash('sha512').update(reverseString).digest('hex');

    if (!hash || expectedHash !== hash || status !== 'success') {
      if (txnid) {
        await supabaseAdmin
          .from('orders')
          .update({ payment_status: 'failed' })
          .eq('razorpay_order_id', txnid);
      }
      return res.redirect('/?order=failed');
    }

    const { data: order, error } = await supabaseAdmin
      .from('orders')
      .update({
        payment_status: 'paid',
        razorpay_payment_id: mihpayid || txnid,
        fulfillment_status: 'processing'
      })
      .eq('razorpay_order_id', txnid)
      .select('*, order_items(*)')
      .single();

    if (error || !order) {
      return res.redirect('/?order=failed');
    }

    for (const item of order.order_items || []) {
      const { data: prod } = await supabaseAdmin
        .from('products')
        .select('stock')
        .eq('id', item.product_id)
        .single();
      if (prod) {
        await supabaseAdmin
          .from('products')
          .update({ stock: Math.max(0, prod.stock - item.quantity) })
          .eq('id', item.product_id);
      }
    }

    res.redirect(`/?order=success&orderNumber=${encodeURIComponent(order.order_number)}`);
  } catch (err) {
    res.redirect('/?order=failed');
  }
});

// Public: PayU Failure Callback
app.post('/api/orders/payu-failure', async (req, res) => {
  try {
    const { txnid } = req.body || {};
    if (txnid) {
      await supabaseAdmin
        .from('orders')
        .update({ payment_status: 'failed' })
        .eq('razorpay_order_id', txnid);
    }
  } catch (e) {}
  res.redirect('/?order=failed');
});

// Admin: List All Products (including inactive)
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Admin: Create Product
app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const p = req.body;
  const id = p.id || p.title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now().toString().slice(-4);
  const { data, error } = await supabaseAdmin
    .from('products')
    .insert({
      id,
      title: p.title,
      category: p.category,
      price: Number(p.price),
      badge: p.badge || 'New Arrival',
      image_url: p.image_url,
      fabric: p.fabric,
      craft: p.craft,
      description: p.description,
      sizes: Array.isArray(p.sizes) ? p.sizes : ['S', 'M', 'L', 'XL'],
      stock: Number(p.stock ?? 10),
      active: p.active !== false
    })
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.status(201).json(data);
});

// Admin: Update Product
app.patch('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('products')
    .update(req.body)
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// Admin: Delete Product
app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const { error } = await supabaseAdmin.from('products').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ deleted: true });
});

// Admin: List Orders with Line Items
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('*, order_items(*)')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Admin: Update Order Fulfillment Status
app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const { fulfillment_status } = req.body;
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ fulfillment_status })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});


// Admin: Get & Update Store Settings (Shipping)
app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  const settings = await getStoreSettings();
  res.json(settings);
});

app.patch('/api/admin/settings', requireAdmin, async (req, res) => {
  const shippingFee = Math.max(0, parseInt(req.body.shippingFee, 10) || 0);
  const freeShippingThreshold = Math.max(0, parseInt(req.body.freeShippingThreshold, 10) || 0);
  memorySettings = { shippingFee, freeShippingThreshold };

  const { error } = await supabaseAdmin
    .from('store_settings')
    .upsert({
      id: 'default',
      shipping_fee: shippingFee,
      free_shipping_threshold: freeShippingThreshold,
      updated_at: new Date().toISOString()
    });

  if (error) {
    return res.json({
      ...memorySettings,
      persisted: false,
      warning: 'Applied immediately in memory. Run store_settings SQL in Supabase so it persists across server restarts.'
    });
  }
  res.json({ ...memorySettings, persisted: true });
});

app.listen(PORT, () => {
  console.log(`NAYRAV server running at http://localhost:${PORT}`);
});
