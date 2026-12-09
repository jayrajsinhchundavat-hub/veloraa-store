require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const Razorpay = require('razorpay');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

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

// Public Config for Frontend (safe keys only)
app.get('/api/config', (req, res) => {
  res.json({
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
    razorpayKeyId: process.env.RAZORPAY_KEY_ID
  });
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

// Public: Create Order & Razorpay Order (server-side price calculation)
app.post('/api/orders/create-razorpay-order', async (req, res) => {
  try {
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
    const discount = cleanPromo === 'VELORAA10' ? Math.round(subtotal * 0.1) : 0;
    const afterDiscount = subtotal - discount;
    const shipping = afterDiscount >= 3999 ? 0 : 199;
    const total = afterDiscount + shipping;

    const rzpOrder = await razorpay.orders.create({
      amount: total * 100, // paise
      currency: 'INR',
      receipt: 'CLT-' + Date.now()
    });

    const orderNumber = 'CLT-' + Math.floor(100000 + Math.random() * 900000);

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
        razorpay_order_id: rzpOrder.id,
        payment_status: 'pending'
      })
      .select()
      .single();

    if (orderErr) return res.status(500).json({ error: orderErr.message });

    const itemsToInsert = verifiedItems.map(vi => ({ ...vi, order_id: orderRow.id }));
    const { error: itemsErr } = await supabaseAdmin.from('order_items').insert(itemsToInsert);
    if (itemsErr) return res.status(500).json({ error: itemsErr.message });

    res.json({
      orderId: orderRow.id,
      orderNumber: orderRow.order_number,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to create order' });
  }
});

// Public: Verify Razorpay Payment Signature
app.post('/api/orders/verify-payment', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const expectedSig = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expectedSig !== razorpay_signature) {
      await supabaseAdmin
        .from('orders')
        .update({ payment_status: 'failed' })
        .eq('razorpay_order_id', razorpay_order_id);
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    const { data: order, error } = await supabaseAdmin
      .from('orders')
      .update({
        payment_status: 'paid',
        razorpay_payment_id,
        fulfillment_status: 'processing'
      })
      .eq('razorpay_order_id', razorpay_order_id)
      .select('*, order_items(*)')
      .single();

    if (error) return res.status(500).json({ error: error.message });

    // Decrement stock for each purchased item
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

    res.json({ success: true, orderNumber: order.order_number });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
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

app.listen(PORT, () => {
  console.log(`VELORAA server running at http://localhost:${PORT}`);
});
